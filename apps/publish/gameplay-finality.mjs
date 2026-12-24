/** The terminal complete command is a source witness, never a maximum clock. */
export function gameplayFinality(source, manifest) {
  if (!source || !['complete', 'truncated'].includes(source.completeness) ||
      (source.completeness === 'complete' && source.last_certain_tick !== null) ||
      (source.completeness === 'truncated' && (!Number.isSafeInteger(source.last_certain_tick) ||
        source.last_certain_tick < 0 || source.last_certain_tick > 4294967295)))
    throw Error('missing or invalid gameplay finality');
  if (manifest !== undefined && (manifest?.source?.sha256 !== source.sha256 ||
      typeof manifest.source.incomplete !== 'boolean' ||
      manifest.source.incomplete !== (source.completeness === 'truncated')))
    throw Error('gameplay finality does not match speech source');
  return { completeness: source.completeness, last_certain_tick: source.last_certain_tick };
}
