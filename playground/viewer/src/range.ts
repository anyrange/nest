// The stretch of time the views are of: the last so long, or from one time to another. It is kept
// as the API takes it, so that "the last hour" stays the last hour in a link and as time goes on.

export interface Range {
  /** How long ago (`15m`, `7d`), or an ISO date. */
  readonly from: string;
  /** An ISO date. Without one it goes on to now. */
  readonly to?: string;
}

const UNITS: { readonly [unit: string]: number | undefined } = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export const PRESETS = [
  { from: "15m", label: "Last 15 minutes" },
  { from: "1h", label: "Last hour" },
  { from: "6h", label: "Last 6 hours" },
  { from: "24h", label: "Last 24 hours" },
  { from: "7d", label: "Last 7 days" },
  { from: "14d", label: "Last 14 days" },
] as const;

export const DEFAULT_RANGE: Range = { from: "24h" };

/** How long ago `15m` is, in milliseconds. */
const agoOf = (text: string): number | undefined => {
  const parts = /^([1-9]\d{0,4})([mhd])$/.exec(text);
  const unit = UNITS[parts?.[2] ?? ""];
  return unit === undefined ? undefined : Number(parts?.[1]) * unit;
};

const isoOf = (text: string | null): string | undefined => {
  const at = text === null ? Number.NaN : Date.parse(text);
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
};

/** The range that is said, or the last day where it says none that can be. */
export const readRange = (from: string | null, to: string | null): Range => {
  if (from !== null && agoOf(from) !== undefined) {
    return { from };
  }
  const start = isoOf(from);
  if (start === undefined) {
    return DEFAULT_RANGE;
  }
  const end = isoOf(to);
  if (end === undefined) {
    return { from: start };
  }
  return start < end ? { from: start, to: end } : DEFAULT_RANGE;
};

/** When it begins and ends, in milliseconds since the epoch. */
export const boundsOf = ({ from, to }: Range, now: number) => {
  const ago = agoOf(from);
  return {
    start: ago === undefined ? Date.parse(from) : now - ago,
    end: to === undefined ? now : Date.parse(to),
  };
};

export const lengthOf = (range: Range, now: number): number => {
  const { start, end } = boundsOf(range, now);
  return Math.max(0, end - start);
};

const moment = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const WORDS: { readonly [unit: string]: string | undefined } = { m: "minute", h: "hour", d: "day" };

export const labelOf = ({ from, to }: Range): string => {
  const preset = PRESETS.find((each) => each.from === from);
  if (preset !== undefined) {
    return preset.label;
  }
  if (agoOf(from) !== undefined) {
    const count = Number(from.slice(0, -1));
    const word = WORDS[from.slice(-1)] ?? "";
    return count === 1 ? `Last ${word}` : `Last ${count} ${word}s`;
  }
  const start = moment.format(new Date(from));
  return to === undefined ? `Since ${start}` : `${start} to ${moment.format(new Date(to))}`;
};

const two = (value: number) => String(value).padStart(2, "0");

/** A time as a `datetime-local` field has it, by the reader's own clock. */
export const toField = (at: number): string => {
  const date = new Date(at);
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
};

/** What two such fields say, or what is wrong with it. */
export const fromFields = (from: string, to: string): Range | { readonly problem: string } => {
  const start = isoOf(from);
  const end = isoOf(to);
  if (start === undefined || end === undefined) {
    return { problem: "Give both a day and a time." };
  }
  return start < end ? { from: start, to: end } : { problem: "The start must be before the end." };
};
