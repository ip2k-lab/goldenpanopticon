/** Check names only; the receiver separately binds both endpoints to its local server. */
export async function assertOracleDatabaseBinding(
  source: { query(sql: string): Promise<{ rows: Array<{ database: string }> }> },
  order: { query(sql: string): Promise<{ rows: Array<{ database: string }> }> },
  expected: string | undefined,
): Promise<void> {
  if (!expected || expected.includes('\0')) throw new Error('Expected database required');
  const results = await Promise.all([source.query('SELECT current_database() AS database'),
    order.query('SELECT current_database() AS database')]);
  if (results.some(result => result.rows.length !== 1 || result.rows[0].database !== expected)) {
    throw new Error('Source oracle database mismatch');
  }
}
