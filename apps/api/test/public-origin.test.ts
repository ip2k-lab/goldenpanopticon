import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { requirePublicOrigin } from '../src/public-origin.js';
import { paperPageReferences, type PaperPage } from '../src/screenplay-paper.js';

const cases = JSON.parse(readFileSync(new URL('../../../test/public-origin-cases.json', import.meta.url), 'utf8'));
test('public origin accepts canonical HTTPS only', () => {
  for (const value of cases.valid) assert.equal(requirePublicOrigin(value), value);
  for (const value of cases.invalid) assert.throws(() => requirePublicOrigin(value), /Invalid public origin/);
});
test('cast and every profile link must use the configured public origin', () => {
  const origin = 'https://papers.example.invalid:8443', steam = '76561198000000001';
  const page = { number: 1, castAvatars: [{ steamId: steam, x: 108, y: 72, size: 20 }],
    elements: [{ kind: 'link', url: origin + '/#speaker/' + steam, x: 108, y: 72, width: 100, height: 12 }] } as PaperPage;
  assert.deepEqual(paperPageReferences(page, 1, 0, origin), []);
  assert.throws(() => paperPageReferences(page, 1, 0, 'https://other.example.invalid'));
  for (const url of ['https://other.example.invalid/#speaker/' + steam, origin + '/#speaker/' + steam + '/extra', 'javascript:alert(1)'])
    assert.throws(() => paperPageReferences({ ...page, castAvatars: undefined,
      elements: [{ ...page.elements[0], url }] }, 1, 0, origin));
});
