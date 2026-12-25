// A command's output as styled runs of text: SGR colors, and the carriage returns a progress bar
// redraws its line with. Every other escape sequence is dropped.

export interface AnsiSpan {
  readonly text: string;
  /** One of the eight colors, by name; a bright one is the same name, and bright black is `gray`. */
  readonly color?: AnsiColor | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly underline?: boolean | undefined;
}

const COLORS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "gray",
] as const;
export type AnsiColor = (typeof COLORS)[number];

type Style = Omit<AnsiSpan, "text">;

const applyCodes = (style: Style, codes: ReadonlyArray<number>): Style => {
  let next = style;
  for (let index = 0; index < codes.length; index++) {
    const code = codes[index] ?? 0;
    if (code === 0) {
      next = {};
    } else if (code === 1) {
      next = { ...next, bold: true };
    } else if (code === 2) {
      next = { ...next, dim: true };
    } else if (code === 4) {
      next = { ...next, underline: true };
    } else if (code === 22) {
      next = { ...next, bold: undefined, dim: undefined };
    } else if (code === 24) {
      next = { ...next, underline: undefined };
    } else if (code === 39) {
      next = { ...next, color: undefined };
    } else if (code >= 30 && code <= 37) {
      next = { ...next, color: COLORS[code - 30] };
    } else if (code >= 90 && code <= 97) {
      // Bright black is what tools print their asides in.
      next = { ...next, color: code === 90 ? "gray" : COLORS[code - 90] };
    } else if (code === 38 || code === 48) {
      // A 256-color or true-color value: skipped with its arguments, which are not codes. It still
      // ends the text color before it.
      next = code === 38 ? { ...next, color: undefined } : next;
      index += codes[index + 1] === 5 ? 2 : codes[index + 1] === 2 ? 4 : 0;
    }
  }
  return next;
};

const ESCAPE =
  // oxlint-disable-next-line no-control-regex -- the escapes a terminal is sent are what it finds
  /\u001B(?:\[([\d;:?]*)([ -/]*[@-~])|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[ -/]*[0-Z\\^-~])/g;

/** What is left on a line after its carriage returns: the last thing drawn. */
const settleLine = (line: string) => {
  const drawn = line.replace(/\r+$/, "");
  return drawn.slice(drawn.lastIndexOf("\r") + 1);
};

/** The output's lines, each as its spans. */
export const parseAnsi = (output: string): ReadonlyArray<ReadonlyArray<AnsiSpan>> => {
  let style: Style = {};
  return output.split("\n").map((raw) => {
    const line = settleLine(raw);
    const spans: Array<AnsiSpan> = [];
    const push = (text: string) => {
      if (text !== "") {
        spans.push({ text, ...style });
      }
    };
    let at = 0;
    for (const match of line.matchAll(ESCAPE)) {
      push(line.slice(at, match.index));
      at = match.index + match[0].length;
      if (match[2] === "m") {
        style = applyCodes(style, (match[1] ?? "").split(/[;:]/).map(Number));
      }
    }
    push(line.slice(at));
    return spans;
  });
};
