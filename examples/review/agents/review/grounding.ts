// Quote grounding, after Kesha's `review/grounding.ts`: a finding is kept when its quote is on
// a line of the file at the reviewed commit, and moved to the nearest such line; the line number
// is the part models get wrong, the quote is what grounds the finding.
import { createHash } from "node:crypto";

/** A quote shorter than this must be the whole line, or `}` would match almost any line. */
const MIN_QUOTE_LENGTH = 8;

export const normalize = (value: string): string => value.replaceAll(/\s+/g, " ").trim();

/** What names a finding across reviews: its file and the code it quotes. */
export const findingId = (path: string, quote: string): string =>
  createHash("sha256")
    .update(`${path}\n${normalize(quote)}`)
    .digest("hex")
    .slice(0, 16);

const quoteMatches = (text: string, quote: string) => {
  const line = normalize(text);
  return line.includes(quote) && (quote === line || quote.length >= MIN_QUOTE_LENGTH);
};

/** The quote's longest word: what to search the file for, before matching whole lines. */
export const searchWord = (quote: string): string =>
  normalize(quote)
    .split(" ")
    .reduce((longest, word) => (word.length > longest.length ? word : longest), "");

/**
 * The number of the line the quote is on, nearest to `line` (the earlier one on a tie), among
 * `lines` (number and text), or `undefined` when it is on none.
 */
export const groundedLine = (
  lines: Iterable<readonly [number, string]>,
  quote: string,
  line: number,
): number | undefined => {
  const wanted = normalize(quote);
  if (wanted === "") {
    return undefined;
  }
  return [...lines]
    .flatMap(([number, text]) => (quoteMatches(text, wanted) ? [number] : []))
    .toSorted((a, b) => Math.abs(a - line) - Math.abs(b - line) || a - b)[0];
};

/** `grep -n` output as numbered lines. */
export const numbered = (output: string): Array<readonly [number, string]> =>
  output.split("\n").flatMap((entry) => {
    const match = /^(\d+):(.*)$/.exec(entry);
    return match === null ? [] : [[Number(match[1]), match[2] ?? ""] as const];
  });
