import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { requirePublicOrigin } from './src/public-origin.ts';
const cases = JSON.parse(readFileSync(new URL('../../test/public-origin-cases.json', import.meta.url), 'utf8'));
for (const value of cases.valid) assert.equal(requirePublicOrigin(value), value);
for (const value of cases.invalid) assert.throws(() => requirePublicOrigin(value), /Invalid public origin/);
console.log('Public origin vectors passed');
