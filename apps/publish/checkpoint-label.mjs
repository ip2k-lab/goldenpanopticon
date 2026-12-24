// Keep this allowlist identical to the API and migration 026. Unknown labels
// leave the underlying objective or geometric observation usable.
export function checkpointLabel(value) {
  if (typeof value !== 'string' || value.length < 2 || value.length > 96 ||
      /[^A-Za-z0-9 '().-]/.test(value) || !/^[A-Za-z0-9]/.test(value) ||
      !/[A-Za-z0-9)]$/.test(value) || value.includes('  ') ||
      /^(point|checkpoint|control point)$/i.test(value)) return null;
  return value;
}
