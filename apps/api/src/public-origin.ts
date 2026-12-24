/** A deployment origin is explicit and canonical, never inferred from a request. */
export function requirePublicOrigin(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\\')) throw Error('Invalid public origin');
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw Error('Invalid public origin'); }
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(parsed.hostname) || parsed.protocol !== 'https:' || parsed.username || parsed.password ||
      parsed.port === '0' || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin !== value)
    throw Error('Invalid public origin');
  return value;
}
