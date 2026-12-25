// Diffs as lines with numbers: git's unified patch as its files, and two texts (what a tool call
// says it changed) as one hunk.

export interface DiffLine {
  readonly kind: "add" | "remove" | "context";
  readonly text: string;
  readonly old?: number;
  readonly new?: number;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: ReadonlyArray<DiffLine>;
}

export interface PatchFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly binary: boolean;
  readonly hunks: ReadonlyArray<DiffHunk>;
}

const splitLines = (text: string | undefined): ReadonlyArray<string> =>
  text === undefined || text === "" ? [] : text.replace(/\n$/, "").split("\n");

const HEADER = /^diff --git (?:"a\/.+"|a\/.+) ("b\/.+"|b\/.+)$/;

const BYTES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** A name as git writes it: one with a quote, a control character or, often, no ASCII is quoted. */
const nameOf = (written: string): string => {
  if (!written.startsWith('"')) {
    return written;
  }
  const encoder = new TextEncoder();
  const parts = written.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g);
  const bytes = [...parts].flatMap(([part, octal, escaped]) => {
    if (octal !== undefined) {
      return [Number.parseInt(octal, 8)];
    }
    const byte = BYTES[escaped ?? ""];
    return byte === undefined ? [...encoder.encode(escaped ?? part)] : [byte];
  });
  return new TextDecoder().decode(new Uint8Array(bytes));
};

/** A unified patch as files, hunks and numbered lines. */
export const parsePatch = (text: string): ReadonlyArray<PatchFile> => {
  const files: Array<{
    path: string;
    oldPath?: string;
    binary: boolean;
    hunks: Array<{ header: string; lines: Array<DiffLine> }>;
  }> = [];
  let oldLine = 0;
  let newLine = 0;
  for (const line of splitLines(text)) {
    const file = files.at(-1);
    if (line.startsWith("diff --git ")) {
      const to = HEADER.exec(line)?.[1];
      const path = to === undefined ? line.slice("diff --git ".length) : nameOf(to).slice(2);
      files.push({ path, binary: false, hunks: [] });
    } else if (file === undefined) {
      continue;
    } else if (line.startsWith("rename from ")) {
      file.oldPath = nameOf(line.slice("rename from ".length));
    } else if (line.startsWith("Binary files ")) {
      file.binary = true;
    } else if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldLine = Number(match?.[1] ?? 0);
      newLine = Number(match?.[2] ?? 0);
      file.hunks.push({ header: line, lines: [] });
    } else {
      const hunk = file.hunks.at(-1);
      // The file's own header: `index`, `---`, `+++`. Past its first hunk, `--- x` is a removed line.
      if (hunk === undefined || line.startsWith("\\")) {
        continue;
      }
      if (line.startsWith("+")) {
        hunk.lines.push({ kind: "add", text: line.slice(1), new: newLine++ });
      } else if (line.startsWith("-")) {
        hunk.lines.push({ kind: "remove", text: line.slice(1), old: oldLine++ });
      } else if (line.startsWith(" ") || line === "") {
        hunk.lines.push({ kind: "context", text: line.slice(1), old: oldLine++, new: newLine++ });
      }
    }
  }
  return files;
};

/**
 * Two texts as a diff of lines: the common lines kept by a longest common subsequence where
 * that is cheap, else by their common start and end.
 */
export const diffTexts = (before: string | undefined, after: string | undefined): DiffHunk => {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const lines: Array<DiffLine> = [];
  const context = 3;
  for (let index = Math.max(0, start - context); index < start; index++) {
    lines.push({ kind: "context", text: a[index] ?? "", old: index + 1, new: index + 1 });
  }
  if (midA.length * midB.length <= 4_000_000) {
    // LCS table, from the end.
    const n = midA.length;
    const m = midB.length;
    const table: Array<Uint32Array> = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = table[i];
      const below = table[i + 1];
      if (row === undefined || below === undefined) {
        continue;
      }
      for (let j = m - 1; j >= 0; j--) {
        row[j] =
          midA[i] === midB[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        lines.push({
          kind: "context",
          text: midA[i] ?? "",
          old: start + i + 1,
          new: start + j + 1,
        });
        i++;
        j++;
      } else if (j < m && (i >= n || (table[i]?.[j + 1] ?? 0) > (table[i + 1]?.[j] ?? 0))) {
        lines.push({ kind: "add", text: midB[j] ?? "", new: start + j + 1 });
        j++;
      } else {
        lines.push({ kind: "remove", text: midA[i] ?? "", old: start + i + 1 });
        i++;
      }
    }
  } else {
    midA.forEach((text, index) => lines.push({ kind: "remove", text, old: start + index + 1 }));
    midB.forEach((text, index) => lines.push({ kind: "add", text, new: start + index + 1 }));
  }
  for (let offset = 0; offset < context && endA + offset < a.length; offset++) {
    lines.push({
      kind: "context",
      text: a[endA + offset] ?? "",
      old: endA + offset + 1,
      new: endB + offset + 1,
    });
  }
  return { header: "", lines };
};

export const countLines = (hunk: DiffHunk) => ({
  additions: hunk.lines.filter((line) => line.kind === "add").length,
  deletions: hunk.lines.filter((line) => line.kind === "remove").length,
});

/** The lines a file adds and removes, over its hunks. */
export const countFile = (file: PatchFile) =>
  countLines({ header: "", lines: file.hunks.flatMap(({ lines }) => lines) });
