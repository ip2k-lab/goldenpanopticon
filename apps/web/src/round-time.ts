import { timeLabel } from './transcript-state';

export function roundTimeInput(milliseconds: string | null): string {
  if (!milliseconds) return '';
  const value = Number(milliseconds);
  if (!/^\d+$/.test(milliseconds) || !Number.isSafeInteger(value)) return milliseconds;
  const remainder = value % 1000;
  return timeLabel(value) + (remainder ? '.' + String(remainder).padStart(3, '0') : '');
}

export function roundTimeMilliseconds(input: string): number | null {
  const match = /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(input);
  if (!match) return null;
  const value = Number(match[1]) * 60_000 + Number(match[2]) * 1000 +
    Number((match[3] ?? '').padEnd(3, '0'));
  return Number.isSafeInteger(value) ? value : null;
}
