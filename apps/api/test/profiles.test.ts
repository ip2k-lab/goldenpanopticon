import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, symlink, rm, utimes } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const scratch = fileURLToPath(new URL('.', import.meta.url));
import { join } from 'node:path';
import {
  canonicalSteamId,
  steamProfileUrl,
  cachedAvatar,
  eotlSearchUrl,
  eotlStatsUrl,
  registerProfiles,
  PgProfileCatalog,
  type ProfileCatalog,
  type SpeakerProfile,
} from '../src/profiles.js';
const id = '76561197960265729'; // Synthetic account value; no live request.
const profile: SpeakerProfile = {
  steam_id: id,
  steam_url: steamProfileUrl(id)!,
  eotl_stats_url: eotlSearchUrl(id),
  avatar_url: `/api/speakers/${id}/avatar`,
  snapshot: '1',
  first_seen: {
    name: 'Synthetic',
    steam_id: null,
    demo_id: 'demo-test',
    recorded_at: null,
    basis: 'recording_date_unknown',
  },
  latest_name: 'Synthetic',
  clip_count: 1,
  session_count: 1,
  alias_count: 1,
  alias_offset: 0,
  next_alias_offset: null,
  aliases: [],
  sessions: [],
  offset: 0,
  next_offset: null,
};

test('Steam links preserve uint64 precision and reject untrusted identities', () => {
  assert.equal(canonicalSteamId(id), id);
  assert.equal(canonicalSteamId('76561202255233023'), '76561202255233023');
  for (const invalid of [
    '76561197960265728',
    '76561202255233024',
    '../avatar',
    'https://example.com',
    id + '?x=1',
    Number(id),
    '00000000000000000',
    null,
  ])
    assert.equal(canonicalSteamId(invalid), null);
  assert.equal(steamProfileUrl(id), `https://steamcommunity.com/profiles/${id}`);
});

test('profile routes use readonly catalog and never fetch missing avatars', async (t) => {
  let calls = 0;
  const catalog: ProfileCatalog = {
    profile: async (value, offset) => {
      calls++;
      assert.equal(value, id);
      return { ...profile, offset };
    },
    exists: async () => false,
  };
  const app = Fastify();
  registerProfiles(app, catalog);
  t.after(() => app.close());
  const result = await app.inject(`/api/speakers/${id}?offset=50`);
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().offset, 50);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal((await app.inject(`/api/speakers/${id}/avatar`)).statusCode, 404);
  assert.equal((await app.inject('/api/speakers/76561197960265728')).statusCode, 404);
  assert.equal((await app.inject(`/api/speakers/${id}?offset=-1`)).statusCode, 400);
  assert.equal((await app.inject(`/api/speakers/${id}?url=https://example.com`)).statusCode, 400);
  assert.equal(calls, 1);
});

test('avatar reads reject symlinks, oversized, stale and non-JPEG content', async (t) => {
  const root = await mkdtemp(join(scratch, '.tf2-profile-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, `${id}.jpg`);
  await writeFile(filename, Buffer.from([255, 216, 255, 0, 255, 217]));
  assert.ok(await cachedAvatar(root, id));
  await utimes(filename, 0, 0);
  assert.equal(await cachedAvatar(root, id), null);
  await writeFile(filename, Buffer.alloc(131073));
  assert.equal(await cachedAvatar(root, id), null);
  await writeFile(filename, '<svg onload="alert(1)"/>');
  assert.equal(await cachedAvatar(root, id), null);
  await rm(filename);
  await symlink('/etc/hosts', filename);
  assert.equal(await cachedAvatar(root, id), null);
  assert.equal(await cachedAvatar(root, '../etc/hosts'), null);
});

test('avatars are unavailable immediately after speaker eligibility disappears', async (t) => {
  const root = await mkdtemp(join(scratch, '.tf2-profile-access-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, `${id}.jpg`), Buffer.from([255, 216, 255, 0, 255, 217]));
  let eligible = true;
  const app = Fastify();
  registerProfiles(app, { profile: async () => profile, exists: async () => eligible }, root);
  t.after(() => app.close());
  const available = await app.inject(`/api/speakers/${id}/avatar`);
  assert.equal(available.statusCode, 200);
  assert.equal(available.headers['content-type'], 'image/jpeg');
  assert.equal(available.headers['x-content-type-options'], 'nosniff');
  assert.equal(available.headers['cache-control'], 'private, no-cache, must-revalidate');
  eligible = false;
  assert.equal((await app.inject(`/api/speakers/${id}/avatar`)).statusCode, 404);
});

test('Postgres profiles use one bounded protected metadata read and preserve paging', async () => {
  const queries: {text:string;values:unknown[]}[]=[];let acquisitions=0,releases=0;
  const metadata={...profile,latest_name:'Newest',clip_count:51,session_count:51,alias_count:26,
    aliases:Array.from({length:26},(_,i)=>({name:`Alias ${i}`,clip_count:1,session_count:1})),
    sessions:Array.from({length:51},(_,i)=>({demo_id:`demo x&${i}`,map:'test',recorded_at:null,clip_count:1}))};
  const pool={connect:async()=>{acquisitions++;return {
    query:async(text:string,values:unknown[]=[])=>{queries.push({text,values});return {rows:text.startsWith('WITH ')?[{ready:true,snapshot:'7',profile:metadata}]:[]}},
    release:()=>{releases++},
  }}};
  const result=await new PgProfileCatalog(pool as never).profile(id,0);
  assert.equal(acquisitions,1);assert.equal(releases,1);
  assert.equal(result?.next_offset,50);assert.equal(result?.sessions.length,50);
  assert.equal(result?.next_alias_offset,25);assert.equal(result?.aliases.length,25);
  assert.equal(result?.first_seen.steam_id,null);assert.equal(result?.latest_name,'Newest');
  assert.equal(result?.sessions[0].transcript_href,`#transcript?demoId=demo+x%260&highlightSteamId=${id}`);
  const reads=queries.filter(q=>q.text.startsWith('WITH '));assert.equal(reads.length,1);
  assert.deepEqual(reads[0].values,[null,id,0,0]);assert.ok(reads[0].text.includes('serve.player_directory'));
  assert.ok(queries.every(q=>!q.text.includes(id)&&!q.text.includes('serve.clips')&&!q.text.includes('serve.session_roster')));
  assert.deepEqual(queries.slice(0,3).map(q=>q.text),['BEGIN READ ONLY','SET LOCAL jit=off',"SET LOCAL statement_timeout='5s'"]);
  assert.equal(queries.at(-1)?.text,'COMMIT');
});

test('profile pages preserve snapshot and reject expired snapshots', async (t) => {
  const calls: unknown[][] = [];
  const app = Fastify();
  registerProfiles(app, {
    profile: async (...args) => {
      calls.push(args);
      if (args[3] === '8') throw new (await import('../src/catalog.js')).HttpError(409, 'Profile snapshot expired');
      return { ...profile, offset: args[1], alias_offset: args[2] ?? 0 };
    },
    exists: async () => false,
  });
  t.after(() => app.close());
  const page = await app.inject(`/api/speakers/${id}?offset=50&aliasOffset=25&snapshot=7`);
  assert.equal(page.statusCode, 200);
  assert.deepEqual(calls[0], [id, 50, 25, '7']);
  assert.equal((await app.inject(`/api/speakers/${id}?snapshot=8`)).statusCode, 409);
  assert.equal((await app.inject(`/api/speakers/${id}?aliasOffset=-1`)).statusCode, 400);
  assert.equal((await app.inject(`/api/speakers/${id}?snapshot=oops`)).statusCode, 400);
});

test('profile catalog fails closed for a missing pinned snapshot', async () => {
  const pool = {connect:async()=>({query:async()=>({rows:[{ready:false}]}),release:()=>{}})};
  const catalog = new PgProfileCatalog(pool as never);
  await assert.rejects(catalog.profile(id, 50, 25, '9'), /snapshot expired/);
});

test('profile and cached avatar delivery reject a policy change during a read', async (t) => {
  const root = await mkdtemp(join(scratch, '.tf2-profile-policy-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  await writeFile(join(root,`${id}.jpg`),Buffer.from([255,216,255,0,255,217]));
  let epoch=0;
  const app=Fastify();
  registerProfiles(app,{
    policyEpoch:async()=>String(epoch),
    profile:async()=>{epoch++;return profile;},
    exists:async()=>{epoch++;return true;},
  },root);
  t.after(()=>app.close());
  assert.equal((await app.inject(`/api/speakers/${id}`)).statusCode,409);
  assert.equal((await app.inject(`/api/speakers/${id}/avatar`)).statusCode,409);
});

test('EotL stats link uses a recorded player number only from a safe local metadata file', async (t) => {
  const eid = '76561198000000002'; // Synthetic account; no live request.
  const search = `https://limoncellostats.com/hlstats.php?mode=search&q=${eid}&st=uniqueid&game=tf`;
  const player = 'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321';
  const root = await mkdtemp(join(scratch, '.tf2-profile-eotl-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, `${eid}.json`);
  const cached = (extra: object) => JSON.stringify({ status: 'cached', checked_at: 1, next_attempt: 2, sha256: 'a'.repeat(64), bytes: 6, ...extra });
  assert.equal(eotlSearchUrl(eid), search);
  assert.equal(await eotlStatsUrl(undefined, eid), search);
  assert.equal(await eotlStatsUrl(root, eid), search); // absent file
  await writeFile(filename, cached({ eotl_player: 987654321 }));
  assert.equal(await eotlStatsUrl(root, eid), player);
  await writeFile(filename, cached({}));
  assert.equal(await eotlStatsUrl(root, eid), search);
  for (const bad of [0, -1, 1.5, '987654321', true, null, 2 ** 53, [987654321], { n: 987654321 }]) {
    await writeFile(filename, cached({ eotl_player: bad }));
    assert.equal(await eotlStatsUrl(root, eid), search, String(bad));
  }
  for (const malformed of ['{"eotl_player":987654321', '', 'null', '987654321', '[{"eotl_player":987654321}]'] ) {
    await writeFile(filename, malformed);
    assert.equal(await eotlStatsUrl(root, eid), search, malformed);
  }
  // Valid JSON past the 2 KiB metadata bound.
  await writeFile(filename, cached({ eotl_player: 987654321, pad: 'x'.repeat(2048) }));
  assert.equal(await eotlStatsUrl(root, eid), search);
  // A symlink to an otherwise valid sibling is refused.
  await rm(filename);
  const sibling = join(root, 'sibling.json');
  await writeFile(sibling, cached({ eotl_player: 987654321 }));
  await symlink(sibling, filename);
  assert.equal(await eotlStatsUrl(root, eid), search);
  await rm(filename);
  await mkdir(filename); // a directory, not a regular file
  assert.equal(await eotlStatsUrl(root, eid), search);
  await rm(filename, { recursive: true });
  execFileSync('mkfifo', [filename]); // a FIFO with no writer must not block the read
  assert.equal(await eotlStatsUrl(root, eid), search);
  await assert.rejects(eotlStatsUrl(root, '../etc/hosts'));
});

test('profile route adds the EotL stats link after the profile is authorized', async (t) => {
  const eid = '76561198000000002';
  const root = await mkdtemp(join(scratch, '.tf2-profile-eotl-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, `${eid}.json`), JSON.stringify({ status: 'cached', eotl_player: 987654321 }));
  const { eotl_stats_url: _, ...stored } = { ...profile, steam_id: eid };
  let visible = true;
  const app = Fastify();
  registerProfiles(app, { profile: async () => (visible ? stored : undefined), exists: async () => visible }, root);
  t.after(() => app.close());
  const found = await app.inject(`/api/speakers/${eid}`);
  assert.equal(found.statusCode, 200);
  assert.equal(found.json().eotl_stats_url, 'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321');
  const bare = Fastify();
  registerProfiles(bare, { profile: async () => stored, exists: async () => true });
  t.after(() => bare.close());
  assert.equal((await bare.inject(`/api/speakers/${eid}`)).json().eotl_stats_url, eotlSearchUrl(eid));
  visible = false;
  const hidden = await app.inject(`/api/speakers/${eid}`);
  assert.equal(hidden.statusCode, 404);
  assert.ok(!hidden.body.includes('limoncellostats'));
});
