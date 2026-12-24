import { registerScreenplayPaperRoutes, type ScreenplayPaperFiles, type PaperCatalog } from './screenplay-paper.js';
import {ScreenplayDocumentCache,screenplayTicketExpiry} from './screenplay-document-cache.js';
import { benchmarkLimitersDisabled } from './benchmark-limiters.js';
import {checkpointLabel} from './checkpoint-label.js';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { castAvatarAvailability } from './profiles.js';
import {isConditionGameplayKind,publicConditionEvent} from './screenplay-conditions.js';
import type { FastifyInstance } from 'fastify';
import { isPlayerAction, playerAction, type PlayerAction } from './screenplay-player-events.js';
import { HttpError, NoCatalogError, tokens, type Filters } from './catalog.js';
import { boundaryStatus } from './transcript-media.js';
import type { TranscriptCatalog, TranscriptLine, TranscriptScope } from './transcript-catalog.js';
import { tokenizeRemix, normalizeRemixWord } from './remix-tokenize.js';
import type { ScreenplayCatalog, PageKey, TextRow, GameplayEvent, PlayerChat, TranscriptRenderLine } from './screenplay-catalog.js';

// Larger pages are opt-in reads of an existing signed stream. Bound text before
// public projection duplicates words/entries, then bound the complete wire body.
const signedBatchLimit = 250;
const compressDocument = promisify(gzip);
function checkBatchText(value: unknown, budget = { bytes: 0 }): void {
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value);
    if (budget.bytes > 4 * 1024 * 1024)
      throw new HttpError(413, 'Screenplay batch exceeds text budget; use limit=100 with the same token');
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) checkBatchText(item, budget);
  }
}

type Bound = {
  kind: 'transcript';
  snapshot: string;
  expires: string;
  epoch: string;
  scope: TranscriptScope;
  filters: Filters;
  showEvents?: boolean;
  contentAuthority?: string;
};
/** An allowlist keeps typed chat separate from clip, word and media contracts. */
export function publicChat(chat: PlayerChat): PlayerChat {
  const { chat_id, demo_id, source_ordinal, demo_time_ms, demo_tick, round_number,
    round_time_ms, recorded_at, map, steam_id, handle, channel, is_dead, text } = chat;
  return { chat_id, demo_id, source_ordinal, demo_time_ms, demo_tick, round_number,
    round_time_ms, recorded_at, map, steam_id, handle, channel, is_dead, text };
}
export function publicVoice(line: TranscriptRenderLine, signed: string) {
  const { audio_path, session_order, ...safe } = line as TranscriptRenderLine & Partial<Pick<TranscriptLine, 'audio_path' | 'session_order'>>;
  return {
    ...safe,
    recorded_at_basis: line.recorded_at == null ? null : 'demo_listing',
    context: null,
    audio_url: `/api/clips/${encodeURIComponent(line.clip_id)}/audio?token=${encodeURIComponent(signed)}`,
    words: line.words.map((w) => {
      const status = boundaryStatus(w);
      return {
        ...w,
        boundary_status: status,
        playable: status === 'exact',
        start_seconds: status === 'exact' ? w.start_sample! / w.sample_rate! : null,
      };
    }),
  };
}
export function compactVoice(line: TranscriptRenderLine, signed: string) {
  const { clip_id, demo_id, speaker_name, steam_id, transcript, recorded_at, round_time_ms, demo_time_ms, source_ordinal, quality, words } = publicVoice(line, signed);
  return { clip_id, demo_id, speaker_name, steam_id, transcript, recorded_at, round_time_ms, demo_time_ms, source_ordinal, quality,
    words: words.map(({word_index,text,start_sample,end_sample,sample_rate,playable,boundary_status,start_seconds}) => ({word_index,text,start_sample,end_sample,sample_rate,playable,boundary_status,start_seconds})),
    audio_url: `/api/clips/${encodeURIComponent(clip_id)}/audio?token=${encodeURIComponent(signed)}` };
}
/** Preserve the UI's environment fields; checkpoint labels remain UI-generated from typed indices. */
export function publicEvent(event: GameplayEvent, contextAccess: boolean): GameplayEvent;
export function publicEvent(event: PlayerAction, contextAccess: boolean): PlayerAction;
export function publicEvent(event: GameplayEvent | PlayerAction, contextAccess: boolean): GameplayEvent | PlayerAction;
export function publicEvent(event: GameplayEvent | PlayerAction, contextAccess: boolean): GameplayEvent | PlayerAction {
  if (isPlayerAction(event)) return playerAction(event)!;
  if (isConditionGameplayKind(event.kind)) return publicConditionEvent(event);
  const context = contextAccess ? event.map_context ?? null : null;
  return {
    ...event,
    objective_name: ['teamplay_point_captured','teamplay_capture_blocked'].includes(event.kind) ? checkpointLabel(event.objective_name) : null,
    map_context: context,
    ...(context ? {
      environment_value: context.environment_value,
      environment_basis: context.environment_basis,
      environment_confidence: context.environment_confidence,
    } : {}),
  };
}
/** The table needs action wording and player identity, not scene provenance. */
function compactEvent(event: GameplayEvent | PlayerAction, contextAccess: boolean) {
  const safe = publicEvent(event, contextAccess) as unknown as Record<string, unknown>;
  const keys = ['kind', 'recorded_at', 'demo_time_ms', 'round_number', 'round_time_ms', 'round_time_basis', 'actor_steam_id', 'actor_handle',
    'actor_identity_status', 'target_steam_id', 'target_handle', 'target_identity_status',
    'team', 'player_class', 'actor_context_basis', 'actor_is_world', 'participants',
    'objective_name', 'headshot', 'death_flags_known', 'kill_detail', 'weapon_log_classname', 'weapon_icon', 'weapon_def_index', 'target_status', 'object_type'];
  return Object.fromEntries(keys.filter(key => safe[key] !== undefined).map(key => [key, safe[key]]));
}
function compactChat(chat: PlayerChat) {
  const { recorded_at, demo_time_ms, round_time_ms, steam_id, handle, channel, is_dead, text } = publicChat(chat);
  return { recorded_at, demo_time_ms, round_time_ms, steam_id, handle, channel, is_dead, text };
}
/** Full transcript token positions are authoritative; alignments are attached only after a complete sequential match. */
export function occurrences(line: TranscriptLine, word: string, signed: string) {
  const source = tokenizeRemix(line.transcript ?? ''),
    aligned = line.words.flatMap((w) =>
      tokenizeRemix(w.text).map((t) => ({
        token: t.normalized,
        w,
        single: tokenizeRemix(w.text).length === 1,
      })),
    );
  const matches =
    source.length === aligned.length && source.every((t, i) => t.normalized === aligned[i].token);
  const safeLine = publicVoice(line, signed);
  return source.flatMap((t, index) => {
    if (t.normalized !== word) return [];
    const a = matches ? aligned[index] : undefined,
      w = a?.single ? a.w : undefined;
    const exact = w && boundaryStatus(w) === 'exact';
    const estimateWord = a?.w;
    const estimate =
      estimateWord?.start_ms != null
        ? estimateWord.start_ms / 1000
        : estimateWord?.demo_time_ms != null && line.demo_time_ms != null
          ? (estimateWord.demo_time_ms - line.demo_time_ms) / 1000
          : null;
    const seek = exact
      ? w.start_sample! / w.sample_rate!
      : estimate != null &&
          Number.isFinite(estimate) &&
          estimate >= 0 &&
          estimate <= line.duration_ms / 1000
        ? estimate
        : null;
    return [
      {
        occurrence_id: `${line.clip_id}:${index}`,
        token_index: index,
        word_index: w?.word_index ?? null,
        token: t.normalized,
        text: t.text,
        start: t.start,
        end: t.end,
        line: safeLine,
        playable: !!exact,
        start_seconds: seek,
        timing_basis: exact ? 'native_samples' : seek !== null ? 'asr_estimate' : 'unavailable',
      },
    ];
  });
}
const properties = {
  demoId: { type: 'string', minLength: 1, maxLength: 200 },
  day: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
  steamId: { type: 'string', pattern: '^[0-9]{17}$' },
  token: { type: 'string', maxLength: 4096 },
  cursor: { type: 'string', maxLength: 8192 },
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
};
export function registerScreenplayRoutes(
  app: FastifyInstance,
  catalog: ScreenplayCatalog,
  transcript: TranscriptCatalog,
  secret: string,
  avatarRoot?: string,
  paper?: {files:ScreenplayPaperFiles;catalog:PaperCatalog},
) {
  if (secret.length < 32) throw new Error('TOKEN_SECRET must contain at least32 characters');
  const signer = tokens(secret);
  const documents = new ScreenplayDocumentCache();
  app.addHook('onClose',async()=>documents.clear());
  const limitsDisabled = benchmarkLimitersDisabled();
  let scans = 0;
  const verify = async (b: Bound) => {
    if (
      b.kind !== 'transcript' ||
      !b.scope ||
      !b.snapshot ||
      !Number.isFinite(Date.parse(b.expires))
    )
      throw new HttpError(400, 'Invalid transcript token');
    // Production shares one authority observer. Parallel observations coalesce
    // through its existing single-flight read, without caching across requests.
    const [epoch,snapshot,contentAuthority]=await Promise.all([
      transcript.policy(),transcript.snapshot(b.snapshot),catalog.contentAuthority?.(),
    ]);
    if (b.epoch !== epoch)
      throw new HttpError(409, 'Archive policy changed; reload the page');
    if (Date.parse(b.expires) <= Date.now() || snapshot?.snapshot_id !== b.snapshot)
      throw new HttpError(410, 'Transcript expired; reload the page');
    if (catalog.contentAuthority && b.contentAuthority !== contentAuthority)
      throw new HttpError(409, 'Archive content access changed; reload the page');
  };
  const binding = async (q: any, id?: string, sides = false, eventFilter = false) => {
    const scope: TranscriptScope = {};
    for (const k of ['demoId', 'day', 'steamId'] as const) if (q[k]) scope[k] = q[k];
    if (id) {
      if (!/^[0-9]{17}$/.test(id)) throw new HttpError(400, 'Invalid SteamID64');
      scope.steamId = id;
    }
    if (q.token) {
      const b = signer.read<Bound>(q.token);
      await verify(b);
      for (const k of ['demoId', 'day', 'steamId'] as const)
        if (scope[k] !== undefined && scope[k] !== b.scope[k])
          throw new HttpError(400, 'Scope does not match transcript');
      if (eventFilter) {
        if (typeof b.showEvents !== 'boolean') throw new HttpError(400, 'Invalid transcript event filter');
        const showEvents = b.showEvents;
        if (q.showEvents !== undefined && (q.showEvents === '1') !== showEvents)
          throw new HttpError(400, 'Event filter does not match transcript; reload the page');
        return { ...b, showEvents };
      }
      return b;
    }
    if (sides && scope.steamId) scope.sides = true;
    if (!Object.keys(scope).length) throw new HttpError(400, 'Choose a demo, day or Steam speaker');
    if (
      scope.day &&
      (!Number.isFinite(Date.parse(scope.day)) ||
        new Date(scope.day).toISOString().slice(0, 10) !== scope.day)
    )
      throw new HttpError(400, 'Invalid UTC day');
    const snapshot = await transcript.snapshot();
    if (!snapshot) throw new NoCatalogError();
    const filters: Filters = { demoId: scope.demoId, steamId: scope.steamId };
    if (scope.day) {
      filters.from = scope.day + 'T00:00:00.000Z';
      filters.to = new Date(Date.parse(scope.day) + 86400000).toISOString();
    }
    return {
      kind: 'transcript' as const,
      snapshot: snapshot.snapshot_id,
      expires: screenplayTicketExpiry(Date.now(),snapshot.expires_at),
      epoch: await transcript.policy(),
      ...(catalog.contentAuthority ? { contentAuthority: await catalog.contentAuthority() } : {}),
      scope,
      filters,
      ...(eventFilter ? { showEvents: q.showEvents !== '0' } : {}),
    };
  };
  if(paper)registerScreenplayPaperRoutes(app,paper.files,paper.catalog,{
    binding:q=>binding(q,undefined,true,true),verify,sign:b=>signer.sign(b),
    project:(entry,b,token)=>entry.type==='voice'
      ?{type:'voice',role:entry.role,line:publicVoice(entry.line,entry.role==='cue'
        ?signer.sign({...b,filters:{...b.filters,steamId:entry.line.steam_id}}):token)}
      :entry.type==='chat'?{type:'chat',chat:publicChat(entry.chat)}
        :{type:'event',event:publicEvent(entry.event,true)},
  });
  const cursor = (raw: string | undefined, b: Bound, mode: string) => {
    if (!raw) return undefined;
    const c = signer.read<{
      bound: Bound;
      mode: string;
      key: PageKey;
      reverse: boolean;
      index?: number;
      position?: number;
    }>(raw);
    if (JSON.stringify(c.bound) !== JSON.stringify(b) || c.mode !== mode || !c.key)
      throw new HttpError(400, 'Cursor does not match page');
    return c;
  };
  // Final release check after PDF/CSV formatting: no transcript materialization.
  app.get('/api/screenplay/validate',
    { schema: { querystring: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { ...properties.token, minLength: 1 }, publicationId: { type: 'string', pattern: '^[a-f0-9]{64}$' } } } } },
    async (req, reply) => {
      const q = req.query as { token: string; publicationId?: string };
      const b = await binding(q);
      if (q.publicationId && (!paper || await paper.catalog.publication(b.snapshot, b.scope) !== q.publicationId))
        throw new HttpError(409, 'Screenplay publication changed; reload the page');
      reply.header('Cache-Control', 'no-store');
      return { token: q.token, snapshot: b.snapshot, ...(q.publicationId ? { publicationId: q.publicationId } : {}) };
    });
  app.get('/api/screenplay/credits',
    { schema: { querystring: { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { ...properties.token, minLength: 1 } } } } },
    async (req) => {
      const b = await binding(req.query as {token: string});
      if (!b.scope.demoId || b.scope.day || b.scope.steamId || b.scope.sides)
        throw new HttpError(400, 'Credits require a demo-only transcript');
      if (!catalog.credits) throw new HttpError(503, 'Credits unavailable for this catalog');
      const result = await catalog.credits(b.snapshot, b.scope.demoId);
      const available = result && avatarRoot ? await castAvatarAvailability(avatarRoot, result.cast.map(member => member.steam_id)) : undefined;
      await verify(b);
      if (!result) throw new HttpError(404, 'Credits unavailable for this demo');
      return { snapshot: b.snapshot, demo_id: b.scope.demoId, ...result,
        cast: result.cast.map(member => ({ ...member, ...(available?.[member.steam_id] === undefined ? {} : { avatar_available: available[member.steam_id] }) })) };
    });
  app.get('/api/screenplay/document',
    { schema: { querystring: { type: 'object', additionalProperties: false, required: ['token'], properties: {
      token: { ...properties.token, minLength: 1 }, showEvents: { type: 'string', enum: ['0', '1'] }, projection: { type: 'string', enum: ['compact'] },
    } } } }, async (req, reply) => {
      const q=req.query as {token:string;showEvents?:string;projection?:'compact'};
      const b=await binding(q,undefined,false,true),compact=q.projection==='compact';
      if(compact&&(!b.scope.demoId||b.scope.sides))throw new HttpError(400,'Compact projection requires a demo scope');
      if(!catalog.document||!catalog.documentPublication)throw new HttpError(503,'Prepared screenplay documents unavailable');
      const publication=await catalog.documentPublication(b.snapshot,b.scope);
      const checkCurrent=async()=>{
        const [,current]=await Promise.all([verify(b),catalog.documentPublication!(b.snapshot,b.scope)]);
        if(current!==publication)throw new HttpError(409,'Screenplay publication changed; reload the page');
      };
      // The exact signed ticket includes policy/content identity, snapshot, scope
      // and event filter. Publication and projection distinguish immutable bytes.
      const cacheKey=JSON.stringify([publication,q.token,compact]);
      const abort=new AbortController(),stop=()=>abort.abort();
      req.raw.once('aborted',stop);reply.raw.once('close',stop);
      let bytes;
      try{bytes=await documents.get(cacheKey,Date.parse(b.expires),async signal=>{
        const entries=await catalog.document!(b.snapshot,b.scope,b.showEvents!,compact,signal);
        signal.throwIfAborted();
        if(entries.length>100000)throw new HttpError(413,'Screenplay document exceeds collection budget');
        const safe=entries.map(e=>e.type==='voice'?{
          type:'voice',role:e.role,line:(compact?compactVoice:publicVoice)(e.line,e.role==='cue'
            ?signer.sign({...b,filters:{...b.filters,steamId:e.line.steam_id}}):q.token),
        }:e.type==='chat'?{type:'chat',chat:compact?compactChat(e.chat):publicChat(e.chat)}
          :{type:'event',event:compact?compactEvent(e.event,true):publicEvent(e.event,true)});
        const body=JSON.stringify({snapshot:b.snapshot,expires:b.expires,scope:b.scope,showEvents:b.showEvents,token:q.token,
          entries:safe,total_entries:safe.length,events_available:true,chats_available:true});
        if(Buffer.byteLength(body)>64*1024*1024||body.length*2>64*1024*1024)throw new HttpError(413,'Screenplay document exceeds response budget');
        const plain=Buffer.from(body),gzip=await compressDocument(plain,{level:1});
        signal.throwIfAborted();
        await checkCurrent(); // Rejected fills never enter the cache.
        return {plain,gzip};
      },abort.signal);}
      finally{req.raw.off('aborted',stop);reply.raw.off('close',stop);}
      reply.header('Cache-Control','no-store').header('Vary','Accept-Encoding').type('application/json');
      const acceptsGzip=(req.headers['accept-encoding']??'').split(',').some(value=>{
        const [coding,...parameters]=value.trim().split(';');
        return coding==='gzip'&&!parameters.some(p=>/^q=0(?:\.0*)?$/.test(p.trim()));
      });
      const payload=acceptsGzip?bytes.gzip:bytes.plain;
      // A policy/grant change during collection, projection or compression must
      // refuse the complete document. The global hook also guards transmission.
      await checkCurrent();
      if(acceptsGzip)reply.header('Content-Encoding','gzip');
      return reply.send(payload);
    });
  for (const recent of [false, true])
    app.get(
      recent ? '/api/speakers/:id/voice' : '/api/screenplay',
      { schema: { querystring: { type: 'object', additionalProperties: false,
        properties: { ...properties, limit: { ...properties.limit, maximum: recent ? 100 : signedBatchLimit }, clipId: { type: 'string', minLength: 1, maxLength: 200 }, showEvents: { type: 'string', enum: ['0', '1'] }, projection: { type: 'string', enum: ['compact'] } } } } },
      async (req, reply) => {
        const q = req.query as any;
        if (q.limit > 100 && (!q.token || q.clipId))
          throw new HttpError(400, 'Larger screenplay batches require a token without a clip locator');
        const b = await binding(q, recent ? (req.params as any).id : undefined, !recent, true),
          mode = recent ? 'recent' : 'screenplay',
          c = cursor(q.cursor, b, mode),
          readScope = recent ? { ...b.scope, sides: false } : b.scope,
          compact = q.projection === 'compact';
        if (compact && (recent || !readScope.demoId || readScope.sides)) throw new HttpError(400, 'Compact projection requires a demo scope');
        let located: {key?: PageKey; page_index: number} | undefined;
        if (q.clipId) {
          if (recent || !readScope.demoId || q.cursor) throw new HttpError(400, 'Choose a demo clip without a page cursor');
          if (!catalog.locateClip) throw new HttpError(503, 'Clip navigation unavailable for this catalog');
          located = await catalog.locateClip(b.snapshot, readScope, q.clipId, q.limit, b.showEvents);
          if (!located) throw new HttpError(404, 'Clip unavailable in this demo');
        }
        const page = recent
          ? await catalog.recentEntriesPage?.(b.snapshot,readScope,c?.key,c?.reverse ?? false,q.limit)
          : await catalog.entriesPage?.(b.snapshot,readScope,located?.key ?? c?.key,c?.reverse ?? false,q.limit,b.showEvents,compact);
        const entries = page?.entries ?? await catalog.entries(
          b.snapshot,
          readScope,
          located?.key ?? c?.key,
          c?.reverse ?? false,
          q.limit + 1,
          recent,
          b.showEvents,
          compact,
        );
        if (!page) {entries.splice(q.limit);if (c?.reverse) entries.reverse();}
        if (q.limit > 100) checkBatchText(entries);
        const first = entries[0],
          last = entries.at(-1);
        const exists = async (key: PageKey, reverse: boolean) =>
          !recent && catalog.exists
            ? catalog.exists(b.snapshot, readScope, key, reverse, b.showEvents)
            : (await catalog.entries(b.snapshot, readScope, key, reverse, 1, recent, b.showEvents)).length > 0;
        const hasPrevious = !!first && (page ? page.previous : await exists(first.key, true));
        const hasNext = !!last && (page ? page.next : await exists(last.key, false));
        const totalEntries = !recent && b.scope.demoId
          ? page?.total ?? await catalog.totalEntries?.(b.snapshot, readScope, b.showEvents) : undefined;
        const publication = page?.publication;
        const gameplayAvailable = recent ? false : publication?.gameplay ?? ((await catalog.eventsAvailable?.()) ?? false);
        const playerEventsAvailable = recent ? false : publication?.playerEvents ?? ((await catalog.playerEventsAvailable?.()) ?? false);
        const eventsAvailable = gameplayAvailable || playerEventsAvailable;
        const chatsAvailable = recent ? false : publication?.chats ?? ((await catalog.chatsAvailable?.()) ?? false);
        // Recheck the optional grant after pagination probes, immediately before final policy validation.
        const contextAccess = entries.some((e) => e.type === 'event' && !isPlayerAction(e.event) && e.event.map_context)
          ? publication?.mapContext ?? ((await catalog.mapContextAvailable?.()) ?? false) : false;
        const token = signer.sign(b),
          safe = entries.filter((e) =>
            (e.type !== 'chat' || chatsAvailable) &&
            (e.type !== 'event' || !isPlayerAction(e.event) || playerEventsAvailable)
          ).map((e) =>
            e.type === 'voice'
              ? {
                  type: 'voice',
                  role: e.role,
                  line: (compact ? compactVoice : publicVoice)(
                    e.line,
                    e.role === 'cue'
                      ? signer.sign({ ...b, filters: { ...b.filters, steamId: e.line.steam_id } })
                      : token,
                  ),
                }
              : e.type === 'chat'
                ? { type: 'chat', chat: compact ? compactChat(e.chat) : publicChat(e.chat) }
                : { type: 'event', event: compact ? compactEvent(e.event, contextAccess) : publicEvent(e.event, contextAccess) },
          );
        // Cursors carry a signed boundary, not a client-supplied page number. Old
        // cursors remain valid, but cannot claim an exact position.
        const boundary = located ? located.page_index * q.limit : c ? c.position : 0;
        const offset = Number.isSafeInteger(boundary) && boundary! >= 0 && safe.length === entries.length
          ? (c?.reverse ? boundary! - entries.length : boundary!) : undefined;
        const validOffset = offset !== undefined && offset >= 0 ? offset : undefined;
        const previous = hasPrevious && first ? signer.sign({ bound: b, mode, key: first.key, reverse: true,
          ...(validOffset === undefined ? {} : { position: validOffset }) }) : null;
        const next = hasNext && last ? signer.sign({ bound: b, mode, key: last.key, reverse: false,
          ...(validOffset === undefined ? {} : { position: validOffset + safe.length }) }) : null;
        const result = {
          ...b,
          ...(validOffset === undefined ? {} : { entry_offset: validOffset }),
          kind: undefined,
          epoch: undefined,
          filters: undefined,
          token,
          previous,
          next,
          entries: safe,
          ...(located ? { located_clip_id: q.clipId, page_index: located.page_index } : {}),
          ...(totalEntries === undefined ? {} : { total_entries: totalEntries }),
          events_available: eventsAvailable,
          chats_available: chatsAvailable,
          lines: safe.flatMap((e) => ('line' in e ? [e.line] : [])),
          events: safe.flatMap((e) => ('event' in e ? [e.event] : [])),
        };
        const verifyPage = () => Promise.all([verify(b), publication?.assertCurrent()]);
        if (q.limit > 100) {
          const body = JSON.stringify(result);
          if (Buffer.byteLength(body) > 8 * 1024 * 1024)
            throw new HttpError(413, 'Screenplay batch exceeds response budget; use limit=100 with the same token');
          await verifyPage();
          return reply.type('application/json').send(body);
        }
        await verifyPage();
        return result;
      },
    );
  const scanSchema = {
    type: 'object',
    additionalProperties: false,
    properties: { ...properties, word: { type: 'string', minLength: 1, maxLength: 200 } },
  };
  for (const cloud of [true, false])
    app.get(
      cloud ? '/api/speakers/:id/words' : '/api/speakers/:id/occurrences',
      { schema: { querystring: scanSchema } },
      async (req) => {
        const q = req.query as any,
          b = await binding(q, (req.params as any).id),
          normalized = cloud ? '' : normalizeRemixWord(q.word ?? '');
        if (!cloud && !normalized) throw new HttpError(400, 'Choose one word');
        const scanning = cloud ? !catalog.wordCloud : !catalog.wordOccurrences;
        if (scanning && !limitsDisabled && scans >= 2) throw new HttpError(429, 'Word reader busy; retry shortly');
        if (scanning) scans++;
        try {
          if (cloud && q.cursor) throw new HttpError(400, 'Word cloud does not accept a cursor');
          const readScope = { ...b.scope, sides: false };
          const mode = cloud ? 'cloud' : `occurrences:${normalized}`,
            c = cursor(q.cursor, b, mode),
            signed = signer.sign(b);
          if(cloud && catalog.wordCloud){
            const prepared=await catalog.wordCloud(b.snapshot,readScope);
            await verify(b);await prepared.assertCurrent();
            return {token:signed,snapshot:b.snapshot,scope:b.scope,expires:b.expires,next:null,previous:null,
              words:prepared.words,totalTokens:prepared.totalTokens,distinctTokens:prepared.distinctTokens};
          }
          if(!cloud && catalog.wordOccurrences){
            const prepared=await catalog.wordOccurrences(b.snapshot,readScope,normalized!,c?.key,c?.index??0,q.limit);
            const page=prepared.matches.slice(0,q.limit),extra=prepared.matches[q.limit];
            const ids=[...new Set(page.map(m=>m.clip_id))];
            const lines=ids.length?await transcript.lines(b.snapshot,readScope,undefined,false,ids.length,ids):[];
            const projected=new Map(lines.map(l=>[l.clip_id,occurrences(l,normalized!,signed)]));
            const found=page.map(m=>projected.get(m.clip_id)?.find(o=>o.token_index===m.token_index));
            if(found.some(o=>!o))throw new HttpError(409,'Word index transcript changed');
            if(Buffer.byteLength(JSON.stringify(found))>8*1024*1024)throw new HttpError(413,'Occurrence page exceeds 8 MiB; use a smaller page');
            await verify(b);await prepared.assertCurrent();
            return {token:signed,snapshot:b.snapshot,scope:b.scope,expires:b.expires,previous:null,
              next:extra?signer.sign({bound:b,mode,key:extra.key,index:extra.token_index,reverse:false}):null,occurrences:found};
          }
          let key = c?.key,
            skip = c?.index ?? 0,
            bytes = 0,
            rows = 0,
            totalTokens = 0,
            responseBytes = 0,
            next: string | null = null;
          const counts = new Map<string, number>(),
            found: ReturnType<typeof occurrences> = [];
          const deadline = Date.now() + 10000;
          // An occurrence cursor may resume within a clip. Include it by reading that clip directly first.
          let pending: TextRow[] = [];
          if (c?.key) {
            const ls = await transcript.lines(b.snapshot, readScope, undefined, false, 1, [
              c.key.id,
            ]);
            if (ls.length)
              pending = [{ key: c.key, clip_id: ls[0].clip_id, transcript: ls[0].transcript }];
          }
          outer: while (true) {
            const batch = pending.length
              ? pending.splice(0)
              : cloud && catalog.cloudTexts
                ? await catalog.cloudTexts(b.snapshot, readScope, key, 100)
                : await catalog.texts(b.snapshot, readScope, key, 100);
            if (!batch.length) break;
            const matchingIds = cloud
              ? []
              : batch
                  .filter((r, n) =>
                    tokenizeRemix(r.transcript).some(
                      (t, i) => t.normalized === normalized && (n > 0 || i >= skip),
                    ),
                  )
                  .map((r) => r.clip_id)
                  .slice(0, Math.max(1, q.limit + 1 - found.length));
            const matchingLines = matchingIds.length
              ? await transcript.lines(
                  b.snapshot,
                  readScope,
                  undefined,
                  false,
                  matchingIds.length,
                  matchingIds,
                )
              : [];
            for (const row of batch) {
              bytes += Buffer.byteLength(row.transcript);
              rows++;
              if (bytes > 16 * 1024 * 1024 || rows > 100000 || Date.now() > deadline)
                throw new HttpError(413, 'Word scope exceeds reader budget; narrow the scope');
              const ts = tokenizeRemix(row.transcript);
              if (cloud) {
                for (const t of ts) {
                  totalTokens++;
                  counts.set(t.normalized, (counts.get(t.normalized) ?? 0) + 1);
                }
                if (counts.size > 100000)
                  throw new HttpError(413, 'Word vocabulary exceeds reader budget');
              } else if (ts.some((t, i) => i >= skip && t.normalized === normalized)) {
                const matchedLine = matchingLines.find((l) => l.clip_id === row.clip_id);
                if (matchedLine)
                  for (const o of occurrences(matchedLine, normalized!, signed))
                    if (o.token_index >= skip) {
                      if (found.length === q.limit) {
                        next = signer.sign({
                          bound: b,
                          mode,
                          key: row.key,
                          index: o.token_index,
                          reverse: false,
                        });
                        break outer;
                      }
                      responseBytes += Buffer.byteLength(JSON.stringify(o));
                      if (responseBytes > 8 * 1024 * 1024)
                        throw new HttpError(
                          413,
                          'Occurrence page exceeds 8 MiB; use a smaller page',
                        );
                      found.push(o);
                    }
              }
              skip = 0;
              key = row.key;
            }
            if (!cloud && rows >= 1000) {
              next = signer.sign({
                bound: b,
                mode,
                key,
                index: Number.MAX_SAFE_INTEGER,
                reverse: false,
              });
              break;
            }
          }
          await verify(b);
          const base = {
            token: signed,
            snapshot: b.snapshot,
            scope: b.scope,
            expires: b.expires,
            next,
            previous: null,
          };
          return cloud
            ? {
                ...base,
                words: [...counts]
                  .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                  .slice(0, 200)
                  .map(([token, count]) => ({ token, count })),
                totalTokens,
                distinctTokens: counts.size,
              }
            : { ...base, occurrences: found };
        } finally {
          if (scanning) scans--;
        }
      },
    );
}
