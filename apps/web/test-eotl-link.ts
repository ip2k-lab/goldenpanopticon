import assert from 'node:assert/strict';
import { eotlSearchUrl, eotlStatsHref } from './src/eotl-link.ts';

const id = '76561198000000002'; // Synthetic account.
const search = `https://limoncellostats.com/hlstats.php?mode=search&q=${id}&st=uniqueid&game=tf`;
assert.equal(eotlSearchUrl(id), search);
assert.equal(eotlStatsHref(id, 'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321'), 'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321');
for (const served of [undefined, null, '', 987654321, 'https://example.com/hlstats.php?mode=playerinfo&player=987654321',
  'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=0', 'javascript:alert(1)',
  'https://limoncellostats.com/hlstats.php?mode=playerinfo&player=987654321&x=1', search])
  assert.equal(eotlStatsHref(id, served), search, String(served));
console.log('eotl link ok');
