# Artwork and third-party files

The MIT licence in `LICENSE` covers the code. It does not cover these files:

| Files | What they are |
|---|---|
| `docs/community/golden-frying-panopticon.png`, `apps/web/public/panopticon-logo.png`, `apps/web/public/favicon.png` | The site's logo, made with an image generator. Please don't use it for another site. |
| `apps/web/public/cart/*.webp`, `apps/web/public/cart/*.webm` | Comic Pyro fan art, made with an image generator, and files derived from it. The two `.webm` files are silent. |
| `apps/web/src/assets/fonts/NotoSansMono-Regular.ttf` | Noto Sans Mono, SIL Open Font License 1.1 (`apps/web/public/licenses/NotoSansMono.txt`). |
| `apps/web/src/assets/mark-github.svg` | GitHub's mark from Octicons, MIT (`apps/web/src/assets/mark-github.LICENSE`). |

The site also links to one more TF2 sound without storing it: `apps/web/src/cart-rate-sound.ts` plays a Pyro
voice clip straight from the TF2 Wiki when someone downloads too quickly. Remove that file's address, and
the wiki entry in `apps/api/src/main.ts`, if you don't want visitors' browsers to contact the wiki.

Team Fortress 2, its characters and its item names belong to Valve. This is a fan project. Valve does not endorse it.

## What the live site has that this repository doesn't

goldenpanopticon.com also uses TF2 fonts, two TF2 sounds, a RED team picture and the Manmelter
item icon. They aren't ours to give away, so this repository has stand-ins under the same file
names: a blank picture, a plain drawing, silent sounds and system fonts. To use your own, replace
`apps/web/public/art/red-team.webp`, `apps/web/public/items/manmelter.png`,
`apps/web/public/cart/cart-arrival.webm` and `apps/web/public/cart/pyro-comic-flight.webm`.
