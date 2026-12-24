// Bind admitted catalog IDs to producer witnesses without calculating chronology.
// The caller verifies packet provenance and family revisions in its transaction.
const families = ['voice', 'gameplay', 'native', 'chat'];

export function matchScreenplayOrder(entries, selected) {
  if (!Array.isArray(entries) || !selected || typeof selected !== 'object')
    throw Error('invalid source order input');
  const wanted = new Map();
  for (const family of families) {
    if (!Array.isArray(selected[family])) throw Error('missing selected family');
    const ids = new Map();
    for (const row of selected[family]) {
      if (!row || typeof row.sourceId !== 'string' || !row.sourceId ||
          typeof row.persistedId !== 'string' || !row.persistedId || ids.has(row.sourceId))
        throw Error('invalid or duplicate selected source ID');
      ids.set(row.sourceId, row.persistedId);
    }
    if (new Set(ids.values()).size !== ids.size) throw Error('duplicate selected catalog ID');
    wanted.set(family, ids);
  }
  const seen = new Map(families.map(family => [family, new Set()]));
  const result = [];
  for (const [index, row] of entries.entries()) {
    if (!row || !seen.has(row.family) || typeof row.id !== 'string' || !row.id ||
        !Number.isSafeInteger(row.source_event_order) || row.source_event_order !== index + 1)
      throw Error('invalid or non-dense source order');
    const witnesses = seen.get(row.family);
    if (witnesses.has(row.id)) throw Error('duplicate source witness');
    witnesses.add(row.id);
    const ids = wanted.get(row.family);
    if (ids.has(row.id)) {
      result.push({ family: row.family, persistedId: ids.get(row.id), sourceEventOrder: row.source_event_order });
      ids.delete(row.id);
    }
  }
  if ([...wanted.values()].some(ids => ids.size)) throw Error('selected source lacks witness');
  return result;
}
