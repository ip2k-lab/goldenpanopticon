/** Keep Unicode letters and digits, replacing punctuation/path characters with underscores. */
function component(text: string, lowercase = false) {
  const normalized = text.normalize('NFKC');
  return (lowercase ? normalized.toLowerCase() : normalized)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}
function bounded(text: string, bytes: number) {
  let result = '';
  for (const character of text) {
    if (Buffer.byteLength(result + character, 'utf8') > bytes) break;
    result += character;
  }
  return result.replace(/_+$/g, '');
}
/** At most 205 UTF-8 bytes, below common 255-byte filesystem component limits. */
export function remixFilename(handle: string, phrase: string) {
  return `${bounded(component(handle), 80) || 'speaker'}-${bounded(component(phrase, true), 120) || 'phrase'}.wav`;
}
export function remixDisposition(filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(filename).replace(/[!'()*]/g, (c) =>
    '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
