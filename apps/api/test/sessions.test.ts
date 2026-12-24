import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerSessionRoutes, sessionBoundary, PgSessionCatalog, type SessionCatalog } from '../src/sessions.js';
import { HttpError, tokens } from '../src/catalog.js';
test('sessions bind dates, snapshot and policy; page and expiry are explicit', async () => {
  let epoch='1'; let available=true;
  const catalog:SessionCatalog = {
    policy:async()=>epoch,
    snapshot:async()=>available ? {snapshot_id:'17', expires_at:new Date(Date.now()+60000).toISOString()} : undefined,
    list:async(_snapshot, dates, page)=>({total:101,players_scale:24,sessions:[{demo_id:`demo-${page}`,recorded_at:dates.from ?? null,map:null,active_players:2,average_players:2,lines:7}]})
  };
  const app=Fastify(); app.setErrorHandler((err,_req,reply)=>reply.code((err as HttpError).statusCode ?? 500).send({error:(err as Error).message}));
  registerSessionRoutes(app,catalog,'x'.repeat(32));
  const first=await app.inject('/api/sessions?from=2026-01-01&to=2026-01-31'); assert.equal(first.statusCode,200);
  const body=first.json(); assert.equal(body.players_scale,24); assert.equal(body.sessions[0].lines,7); assert.equal(body.scope,'visible_screenplays'); assert.equal(body.total,101); assert.equal(body.next,true); assert.equal(body.sessions[0].demo_id,'demo-0');
  const query=`token=${encodeURIComponent(body.token)}&from=2026-01-01&to=2026-01-31&page=1`;
  assert.equal((await app.inject('/api/sessions?'+query)).json().sessions[0].demo_id,'demo-1');
  assert.equal((await app.inject('/api/sessions?from=2026-02-31')).statusCode,400);
  assert.equal((await app.inject('/api/sessions?from=0000-01-01')).statusCode,400);
  assert.equal((await app.inject('/api/sessions?from=2026-02-01&to=2026-01-01')).statusCode,400);
  assert.equal((await app.inject('/api/sessions?page=1')).statusCode,400);
  assert.equal((await app.inject('/api/sessions?token='+encodeURIComponent(body.token))).statusCode,400);
  epoch='2'; assert.equal((await app.inject('/api/sessions?'+query)).statusCode,409);
  epoch='1'; available=false; assert.equal((await app.inject('/api/sessions?'+query)).statusCode,410);
  available=true; catalog.list=async()=>{ epoch='2'; return {total:0,sessions:[],players_scale:null}; };
  assert.equal((await app.inject('/api/sessions?'+query)).statusCode,409, 'a policy change during the read suppresses results');
  await app.close();
});

test('sessions accept exact half-open UTC instants and bind token scope', async () => {
  const calls: unknown[] = [];
  const catalog:SessionCatalog = {
    policy:async()=> '1', snapshot:async()=>({snapshot_id:'17',expires_at:new Date(Date.now()+60000).toISOString()}),
    list:async(_snapshot, dates)=>{ calls.push(dates); return {total:101,sessions:[],players_scale:null}; }
  };
  const app=Fastify(); registerSessionRoutes(app,catalog,'x'.repeat(32));
  for (const [from,to,hours] of [
    ['2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z',23],
    ['2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z',25]
  ] as const) {
    const dates={from,to}, q=new URLSearchParams(dates);
    const first=await app.inject('/api/sessions?'+q); assert.equal(first.statusCode,200);
    assert.deepEqual(calls.at(-1), dates);
    assert.equal((Date.parse(sessionBoundary(to,true)!)-Date.parse(sessionBoundary(from)!))/3600000,hours);
    q.set('token',first.json().token); q.set('page','1');
    assert.equal((await app.inject('/api/sessions?'+q)).statusCode,200);
    q.set('to','2026-11-03T08:00:00.000Z');
    assert.equal((await app.inject('/api/sessions?'+q)).statusCode,400,'instants are part of the signed scope');
  }
  for (const from of ['2026-02-31T08:00:00.000Z','2026-03-08T00:00:00','2026-03-08T08:00:00+00:00','0000-01-01T00:00:00.000Z','no']) {
    assert.equal((await app.inject('/api/sessions?'+new URLSearchParams({from}))).statusCode,400);
  }
  assert.equal((await app.inject('/api/sessions?'+new URLSearchParams({from:'2026-03-08T08:00:00.000Z',to:'2026-03-08T08:00:00.000Z'}))).statusCode,400);
  assert.equal(sessionBoundary('2026-01-01'),'2026-01-01T00:00:00.000Z');
  assert.equal(sessionBoundary('2026-01-01',true),'2026-01-02T00:00:00.000Z');
  assert.equal(sessionBoundary(undefined),null);
  await app.close();
});
test('session query sends UTC instants to half-open timestamptz predicates', async () => {
  let values: unknown[] = []; let sql='';
  const pool = {query: async (query: string, args: unknown[]) => {sql=query;values=args;return {rows:[{ready_count:1,total:0,players_scale:null,sessions:[]}]};}};
  const catalog = new PgSessionCatalog(pool as never);
  await catalog.list('17',{from:'2026-01-01',to:'2026-01-01'},0);
  assert.deepEqual(values,['17','2026-01-01T00:00:00.000Z','2026-01-02T00:00:00.000Z',0,20]);
  assert.match(sql,/recorded_at >= \$2::timestamptz/); assert.match(sql,/recorded_at < \$3::timestamptz/);
  await catalog.list('17',{from:'2026-11-01T07:00:00.000Z',to:'2026-11-02T08:00:00.000Z'},1);
  assert.deepEqual(values,['17','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z',20,20]);
});

test('signed page size is required and clamps out-of-range pages', async () => {
  const calls: unknown[][] = [];
  const catalog: SessionCatalog = {
    policy: async () => '1', snapshot: async () => ({snapshot_id:'17', expires_at:new Date(Date.now()+60000).toISOString()}),
    list: async (snapshot, dates, page, size) => {
      calls.push([snapshot, dates, page, size]);
      return {total:25, sessions:page * size! < 25 ? [{demo_id:'synthetic',recorded_at:null,map:null,active_players:null,average_players:null,lines:null}] : [], players_scale:null};
    }
  };
  const secret='x'.repeat(32), app=Fastify(); registerSessionRoutes(app,catalog,secret);
  try {
    const first=(await app.inject('/api/sessions')).json();
    assert.equal(first.page_size,20); assert.equal(first.next,true);
    assert.equal(tokens(secret).read<{page_size:number}>(first.token).page_size,20);
    const last=(await app.inject('/api/sessions?'+new URLSearchParams({token:first.token,page:'999'}))).json();
    assert.equal(last.page,1); assert.equal(last.next,false); assert.equal(last.sessions[0].active_players,null);
    assert.deepEqual(calls.at(-1),['17',{},1,20]);
    const bound={kind:'sessions',snapshot:'17',epoch:'1',expires:new Date(Date.now()+60000).toISOString(),dates:{}};
    assert.equal((await app.inject('/api/sessions?'+new URLSearchParams({token:tokens(secret).sign(bound)}))).statusCode,400, 'missing signed page size is rejected');
    assert.equal((await app.inject('/api/sessions?'+new URLSearchParams({token:tokens(secret).sign({...bound,page_size:11})}))).statusCode,400);
    assert.equal((await app.inject('/api/sessions?'+new URLSearchParams({token:first.token,page_size:'100'}))).json().page_size,20,'unsigned query cannot change the page size');
    const tampered=first.token.slice(0,-2)+'xx';
    assert.equal((await app.inject('/api/sessions?token='+encodeURIComponent(tampered))).statusCode,400);
    for (const page of ['-1','1.5','10000']) assert.equal((await app.inject('/api/sessions?page='+page)).statusCode,400);
  } finally { await app.close(); }
});

test('directory requires one current full publication and reads only sealed public metadata', async () => {
  const calls: {sql:string;args?:unknown[]}[]=[];
  let ready=1, failure:string|undefined, scale:number|null=18;
  const pool={query:async (sql:string,args?:unknown[])=>{
    calls.push({sql,args});
    if (failure) throw Object.assign(new Error('database failure'),{code:failure});
    return {rows:[{ready_count:ready,total:2,players_scale:scale,sessions:[
      {demo_id:'event-only',map:'cp_synthetic',recorded_at:null,active_players:3,average_players:2,lines:0},
      {demo_id:'chat-only',map:null,recorded_at:null,active_players:null,average_players:null,lines:4}
    ]}]};
  }};
  const catalog=new PgSessionCatalog(pool as never);
  const first=await catalog.list('17',{},0);
  assert.deepEqual(first.sessions.map(s=>s.demo_id),['event-only','chat-only']);
  assert.deepEqual(first.sessions.map(s=>s.active_players),[3,null]);
  assert.deepEqual(first.sessions.map(s=>[s.average_players,s.lines]),[[2,0],[null,4]]);
  assert.equal(first.players_scale,18);
  assert.match(calls[0].sql,/max\(average_players\)/,'the meter scale comes from the database');
  const scaleSql=calls[0].sql.match(/\(SELECT max\(average_players\)[^]*?\) AS players_scale/)?.[0] ?? '';
  assert.match(scaleSql,/FROM serve.screenplay_sessions/); assert.doesNotMatch(scaleSql,/filtered|selected|\$[2-5]/,'the scale ignores dates and paging');
  for (scale of [0,null]) assert.equal((await catalog.list('17',{},0)).players_scale,null,'an empty scale draws no meter');
  scale=18; calls.length=0; await catalog.list('17',{},0);
  assert.equal(calls.length,1,'readiness and rows share a single statement snapshot');
  assert.match(calls[0].sql,/FROM serve.screenplay_sessions/);
  assert.match(calls[0].sql,/FROM serve.screenplay_publications/);
  assert.match(calls[0].sql,/build_scope->>'kind'='snapshot'/);
  assert.doesNotMatch(calls[0].sql,/serve\.(clips|words|gameplay_events|player_events|player_chat|session_roster)/);
  assert.doesNotMatch(JSON.stringify(first),/steam_id|first_seen_handle/);
  for (ready of [0,2]) await assert.rejects(catalog.list('17',{},0),(e:unknown)=>e instanceof HttpError && e.statusCode===503);
  ready=1;
  for (failure of ['42P01','42501','42703']) await assert.rejects(catalog.list('17',{},0),(e:unknown)=>e instanceof HttpError && e.statusCode===503);
  failure='57014'; await assert.rejects(catalog.list('17',{},0),/database failure/,'deadlines remain database errors');
});
