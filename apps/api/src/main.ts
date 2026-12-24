import { ScreenplayPaperFiles, PgScreenplayPaperCatalog } from './screenplay-paper.js';
import staticFiles from '@fastify/static';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { observePoolSaturation, servingPoolConfig } from './database-pool.js';
import { PgCatalog } from './catalog.js';
import { PgDiscovery, registerDiscoveryRoutes } from './discovery.js';
import { registerMememelderRoutes } from './mememelder.js';
import {
  PgMememelderVocabularyCatalog,
  registerMememelderVocabularyRoutes,
} from './mememelder-vocabulary.js';
import { PgProfileCatalog, registerProfiles } from './profiles.js';
import { PgRemixCatalog } from './remix-catalog.js';
import { PgScreenplayProjectionCatalog } from './screenplay-read-model-catalog.js';
import { registerScreenplayRoutes } from './screenplay.js';
import { PgSessionCatalog, registerSessionRoutes } from './sessions.js';
import { buildServer } from './server.js';
import { PgTranscriptCatalog } from './transcript-catalog.js';
import { registerTranscriptRoutes } from './transcript.js';
import { servingAuthorityFromDatabase } from './serving-authority-db.js';
import { mediaFromEnvironment } from './media-store.js';
import { demoMediaFromEnvironment, PgDemoCatalog, registerDemoRoutes } from './demos.js';

function secret(name: string): string {
  const file = process.env[name + '_FILE'];
  return file ? readFileSync(file, 'utf8').trim() : (process.env[name] ?? '');
}

// Refuse to start without the broker socket and this generation's allowlist.
const media = mediaFromEnvironment();
// The demo class is optional: no demos.published or no DEMO_PUBLIC_BASE names no demo URL.
const demos = demoMediaFromEnvironment();
const poolConfig = servingPoolConfig(secret('SERVING_DATABASE_URL'));
const pool = observePoolSaturation(new Pool(poolConfig), poolConfig.max!);
const tokenSecret = secret('TOKEN_SECRET');
const authority = servingAuthorityFromDatabase(pool);
const app = buildServer(new PgCatalog(pool, authority), media, tokenSecret, authority);
registerDiscoveryRoutes(app, new PgDiscovery(pool, authority));
registerSessionRoutes(app, new PgSessionCatalog(pool, authority), tokenSecret, demos);
registerDemoRoutes(app, new PgDemoCatalog(pool, authority), demos);
registerMememelderRoutes(app, new PgRemixCatalog(pool, authority), media, tokenSecret);
registerMememelderVocabularyRoutes(app, new PgMememelderVocabularyCatalog(pool, authority));
registerTranscriptRoutes(app, new PgTranscriptCatalog(pool, authority), media, tokenSecret);
registerScreenplayRoutes(
  app,
  new PgScreenplayProjectionCatalog(pool, authority),
  new PgTranscriptCatalog(pool, authority),
  tokenSecret,
  process.env.AVATAR_ROOT,
  process.env.SCREENPLAY_PAPER_ROOT && process.env.SCREENPLAY_PAPER_LAYOUT_DIGEST
    ?{files:new ScreenplayPaperFiles(process.env.SCREENPLAY_PAPER_ROOT,process.env.SCREENPLAY_PAPER_LAYOUT_DIGEST,process.env.PUBLIC_ORIGIN),
      catalog:new PgScreenplayPaperCatalog(pool)}:undefined,
);
registerProfiles(app, new PgProfileCatalog(pool, authority), process.env.AVATAR_ROOT);

if (process.env.WEB_ROOT) {
  await app.register(staticFiles, {
    root: process.env.WEB_ROOT,
    setHeaders(response) {
      response.header(
        'Content-Security-Policy',
        "default-src 'self'; media-src 'self' blob: https://wiki.teamfortress.com/w/images/5/5a/Pyro_cloakedspyidentify01.wav; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
    },
  });
}
app.addHook('onClose', () => pool.end());
await app.listen({
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3100),
});
