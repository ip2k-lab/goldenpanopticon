import { HttpError } from './catalog.js';
/** One satisfiable single range, or a 416. Multi-range and malformed headers are refused. */
export function byteRange(header: string | undefined, size: number) {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) throw new HttpError(416, 'Unsatisfiable range');
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1] ? (m[2] ? Math.min(Number(m[2]), size - 1) : size - 1) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start > end ||
    start >= size
  )
    throw new HttpError(416, 'Unsatisfiable range');
  return { start, end };
}
