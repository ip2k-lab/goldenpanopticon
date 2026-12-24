/** The canonical cover uses fixed-width English text in a monospaced font.
 * The PDF and page commands share the same recorded instant and viewer zone. */
export type DemoCover = {
  map: string | null;
  recordedAt: string | null;
  dateField?: { element: number; offset: number; glyphs: Record<string, string> };
};

export function demoPaperClock(session: Pick<DemoCover, 'map' | 'recordedAt'>, timeZone: string) {
  const map = session.map?.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48).replace(/_+$/, '') || 'unknown_map';
  const date = session.recordedAt && new Date(session.recordedAt);
  if (!date || !Number.isFinite(date.valueOf()))
    return { title: 'RECORDING TIME UNKNOWN', filename: map + '_unknown_datetime-screenplay.pdf' };
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  const month = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'][Number(fields.month) - 1];
  return {
    title: `${fields.day} ${month} ${fields.year} ${fields.hour}:${fields.minute}`,
    filename: `${map}_${fields.year}_${fields.month}_${fields.day}_${fields.hour}_${fields.minute}-screenplay.pdf`,
  };
}
