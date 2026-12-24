/** Deterministic synthetic data only; no archive connections or stored sessions. */
const ids = ['76561198000000001', '76561198000000002'];
const names = ['Fixture Alpha', 'Fixture Beta'];
const tokenPattern = /[\p{L}\p{M}\p{N}]+(?:['’‘ʼ＇][\p{L}\p{M}\p{N}]+)*/gu;
function wav() {
  const frames = 2400, data = new ArrayBuffer(44 + frames * 2), view = new DataView(data);
  const label = (at: number, text: string) => [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  label(0, 'RIFF'); view.setUint32(4, data.byteLength - 8, true); label(8, 'WAVE'); label(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true); view.setUint32(28, 48000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  label(36, 'data'); view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++) view.setInt16(44 + i * 2, Math.sin(i * 2 * Math.PI * 440 / 24000) * 1000, true);
  return data;
}
export function installFixture() {
  const nativeFetch = window.fetch.bind(window);
  const mode = new URLSearchParams(location.search).get('mode') || 'normal';
  const calls: { path: string; query: Record<string, string>; body: any; aborted?: boolean }[] = [];
  const control = { calls, failNextPage: mode === 'page-error', selectionStatus: ({ conflict: 409, malformed: 400, expired: 410 } as Record<string, number>)[mode] || 0, failLookup: true };
  Object.assign(window, { mememelderFixture: control });
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
    if (!url.pathname.startsWith('/api/')) return nativeFetch(input, init);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const query = Object.fromEntries(url.searchParams), path = url.pathname;
    const call = { path, query, body, aborted: false };
    calls.push(call);
    init?.signal?.addEventListener('abort', () => { call.aborted = true; }, { once: true });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const snapshot = body.snapshot || query.snapshot;
    const steamid = body.steamid || query.steamid;
    if (path.endsWith('/speakers')) {
      if (query.q === 'slow') await delay(1100); // Intentionally ignore abort: revision must also reject it.
      if (query.q === 'fail' && control.failLookup) { control.failLookup = false; return json({ error: 'Fixture lookup failure' }, 503); }
      return json({ snapshot, speakers: ids.flatMap((id, i) => !query.q || query.q === 'slow' || query.q === 'fail' || names[i].toLowerCase().includes(query.q.toLowerCase()) ? [{ steamid: id, name: names[i], clip_count: 3 }] : []) });
    }
    if (path.endsWith('/vocabulary')) {
      if (mode === 'delayed') await delay(400);
      return json({ snapshot, steamid, prefix: query.prefix, words: ['go', 'blue', 'extraordinarilylongsyntheticword'].filter(token => token.startsWith(query.prefix || '')).map(token => ({ token, count: 23 })), has_more: false });
    }
    if (path.endsWith('/occurrences')) {
      if (mode === 'delayed') await delay(650);
      if (query.cursor && control.failNextPage) { control.failNextPage = false; return json({ error: 'Fixture page failure' }, 503); }
      const page = query.cursor ? 2 : 1;
      return json({ snapshot, word: query.word, occurrences: [1, 2].map(i => ({
        occurrence_id: `opaque:${steamid}:${snapshot}:${query.word}:${page}:${i}+/=`, clip_id: `synthetic-${page}-${i}`, word_index: i,
        text: query.word, transcript: `Synthetic ${query.word} recording ${page}.${i}.`, map: `cp_fixture_${page}`, recorded_at: mode === 'midnight' ? '2026-01-01T00:30:00Z' : '2026-11-15T12:00:00Z',
        start_sample: 0, end_sample: 2400, sample_rate: 24000,
      })), next: page === 1 ? 'opaque-page-2+/=' : null });
    }
    if (path.endsWith('/check')) {
      if (mode === 'delayed') await delay(500);
      if (body.picks?.length && control.selectionStatus) return json({ error: 'Fixture invalid selection' }, control.selectionStatus);
      const tokens = Array.from(String(body.text).matchAll(tokenPattern), match => ({ text: match[0], normalized: match[0].toLowerCase(), start: match.index!, end: match.index! + match[0].length, available: match[0] !== 'missing' }));
      const missing = tokens.filter(token => !token.available).map(token => token.normalized);
      return json({ snapshot, steamid, text: body.text, tokens, missing, can_generate: !!tokens.length && !missing.length });
    }
    if (path.endsWith('/complete')) {
      // Exercise the API's UTF-16 final-token replacement as well as known appends.
      const last = Array.from(String(body.text).matchAll(tokenPattern)).at(-1);
      const prefix = last?.[0] === 'bl' && last.index! + 2 === body.text.length ? 'bl' : '';
      return json({ snapshot, steamid, text: body.text, prefix, context: [],
        replace: { start: prefix ? last!.index! : body.text.length, end: body.text.length },
        suggestions: [{ token: 'blue', count: 2 }] });
    }
    if (path === '/api/phrases/suggest') return json({ snapshot, suggestions: [{ clip_id: 'synthetic-quote', transcript: 'go blue', kind: 'recorded_quote', sharedTokens: 1, tokenCount: 2 }], missing: [] });
    if (path === '/api/mememelder') {
      if (mode === 'no-alternate' && body.reroll) return new Response(null, { status: 204 });
      if (mode === 'delayed') await delay(500);
      if (body.picks?.length && control.selectionStatus) return json({ error: 'Fixture invalid selection' }, control.selectionStatus);
      return new Response(wav(), { headers: { 'Content-Type': 'audio/wav', 'Content-Disposition': 'attachment; filename="Fixture-go.wav"', 'X-Mememelder-Selection': 'opaque-reroll-selection' } });
    }
    if (path.endsWith('/avatar')) return new Response(null, { status: 404 });
    throw new Error(`Unexpected fixture API path: ${path}`);
  };
}
