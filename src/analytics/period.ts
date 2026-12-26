export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

const MAX_DAILY_SPAN = 31;

export interface Span {
  from: number;
  to: number;
}

export interface Period {
  current: Span;
  previous: Span | null;
  bucket: "day" | "week";
  keys: string[];
  keyOf: (at: string) => string;
}

export function within(span: Span, at: string | null): at is string {
  if (!at) return false;
  const time = Date.parse(at);
  return time >= span.from && time <= span.to;
}

export function dayOf(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

function midnight(time: number): number {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

export function periodFor(days: number, earliest: string | null, now: Date): Period {
  const to = now.getTime();
  const oldest = earliest ? Date.parse(earliest) : to;
  const from = days > 0 ? midnight(to) - (days - 1) * DAY_MS : midnight(Math.min(oldest, to));
  const length = Math.round((midnight(to) - from) / DAY_MS) + 1;
  const bucket = length > MAX_DAILY_SPAN ? "week" : "day";
  const width = (bucket === "week" ? 7 : 1) * DAY_MS;
  const keys = Array.from({ length: Math.ceil((length * DAY_MS) / width) }, (_, i) => dayOf(from + i * width));
  const keyOf = (at: string): string => dayOf(from + Math.floor((Date.parse(at) - from) / width) * width);
  const previous = days > 0 ? { from: from - days * DAY_MS, to: from - 1 } : null;
  return { current: { from, to }, previous, bucket, keys, keyOf };
}
