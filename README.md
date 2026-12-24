# THE GOLDEN FRYING PANOPTICON

<p align="center"><img src="docs/community/golden-frying-panopticon.png" width="300" alt="A golden frying pan with an all-seeing eye"></p>

A searchable archive of Team Fortress 2 voice chat, built from SourceTV demos. This is the code
behind [goldenpanopticon.com](https://goldenpanopticon.com/).

On the site you can search what players said, read a match as a screenplay with kills and chat in
place, listen to any line, download clips, and use **Mememelder** to build a sentence from words
one player actually said.

Only want to get voice, chat or events out of a demo? Use
[tf2-demo-extractor](https://github.com/ip2k-lab/tf2-demo-extractor) on its own.

## How it works

1. `apps/archive` downloads new demos from a SourceTV listing and stores them by hash.
2. `extractor` (the submodule) pulls each player's voice, the chat and the game events out of a demo.
3. `workers/asr` transcribes the voice with Whisper large-v3, and `workers/align` finds where each word starts and ends.
4. `workers/map_context` works out where on the map things happened.
5. `apps/publish` checks finished sessions and loads them into PostgreSQL (`db/`).
6. `apps/api` serves the data with a read-only database role, and `apps/web` is the Vue site.

| Folder | What's in it |
|---|---|
| `apps/web`, `apps/api` | The site and its API (Vue, TypeScript, Fastify) |
| `apps/media-broker` | Serves private audio from S3-compatible storage |
| `apps/archive`, `apps/pipeline`, `apps/gameplay`, `apps/chat`, `apps/profiles` | Jobs that download demos and turn them into data (Python) |
| `apps/publish`, `db` | The publisher and the database schema |
| `workers` | Speech recognition, word alignment and maps |
| `tools` | Printable screenplays, error reporting and CI helpers |

## Try the site locally

You need Node 24.

```sh
git clone --recurse-submodules https://github.com/ip2k-lab/goldenpanopticon.git
cd goldenpanopticon
export PUBLIC_ORIGIN=https://papers.example.invalid VITE_PUBLIC_ORIGIN=https://papers.example.invalid
npm ci --prefix apps/web --ignore-scripts
npm test --prefix apps/web
npm run dev --prefix apps/web
```

The pages open without an API, but this repository has no archive data, so the lists say they couldn't load.
[PUBLIC_ORIGIN.md](PUBLIC_ORIGIN.md) explains the site address setting and how to build the
container. `.github/workflows/checks.yml` shows how to run every test, including the ones that
need PostgreSQL.

## Before you run your own

This is one site's real code, not a packaged product. Expect to change things:

- **Demo source and stats links:** the addresses of the EotL community's replay listing and stats
  site are written into `apps/archive/archive.py`, `apps/chat/hlstats.py`, `apps/profiles/refresh.py`,
  `apps/api/src/profiles.ts` and `apps/web/src/eotl-link.ts`. Point them at your own server, and ask
  before you download from someone else's.
- **Machine names:** `apps/pipeline` uses `hera` and `ares`, the names of our two GPU machines.
- **Images:** `apps/pipeline/Dockerfile.cpu` needs a base image that already has the extractor, aligner and speech packages.
- **Opt-out contact:** set `VITE_OPT_OUT_CONTACT` when you build the site. The page footer tells players to contact that person.
- **Error reporting:** the Sentry project and collector address in `tools/telemetry/tf2_sentry.py` are examples. Reporting is off unless you turn it on.
- **Not included:** deployment scripts, the demo viewer and the archive's data.

People's voices are personal. If you publish an archive, tell players and give them a way out:
`apps/publish/exclusions.mjs` removes a player by Steam ID.

## Licence

The code is under the [MIT licence](LICENSE). The logo and Pyro pictures are not: see [ART.md](ART.md).
