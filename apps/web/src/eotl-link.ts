// EotL stats (HLstatsZ) link for a profile. The API sends the player's own page when the
// refresh worker resolved it; anything else falls back to the Steam ID search.
const EOTL_STATS = 'https://limoncellostats.com/hlstats.php';

export function eotlSearchUrl(steamId: string): string {
  return `${EOTL_STATS}?mode=search&q=${encodeURIComponent(steamId)}&st=uniqueid&game=tf`;
}

export function eotlStatsHref(steamId: string, served?: unknown): string {
  return typeof served === 'string' && /^https:\/\/limoncellostats\.com\/hlstats\.php\?mode=playerinfo&player=[1-9]\d{0,15}$/.test(served)
    ? served
    : eotlSearchUrl(steamId);
}
