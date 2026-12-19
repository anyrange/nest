// The window's diff helpers: git's patches as numbered lines, and a tool's before and after.
import { assert, describe, it } from "vite-plus/test";

import { countLines, diffTexts, parsePatch } from "../web/src/lib/diff.ts";

describe("parsePatch", () => {
  it("numbers the lines of each file's hunks", () => {
    const files = parsePatch(
      [
        "diff --git a/a.txt b/a.txt",
        "index 1..2 100644",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -1,2 +1,2 @@",
        " same",
        "-old",
        "+new",
        "diff --git a/b.png b/b.png",
        "Binary files a/b.png and b/b.png differ",
      ].join("\n"),
    );
    assert.strictEqual(files.length, 2);
    const [text, image] = files;
    assert.strictEqual(text?.path, "a.txt");
    assert.deepStrictEqual(
      text?.hunks[0]?.lines.map((line) => [line.kind, line.old, line.new]),
      [
        ["context", 1, 1],
        ["remove", 2, undefined],
        ["add", undefined, 2],
      ],
    );
    assert.isTrue(image?.binary);
  });
});

describe("diffTexts", () => {
  it("keeps what both share and marks what changed", () => {
    const hunk = diffTexts("a\nb\nc\n", "a\nB\nc\n");
    assert.deepStrictEqual(countLines(hunk), { additions: 1, deletions: 1 });
  });

  it("treats a new file as all added", () => {
    assert.deepStrictEqual(countLines(diffTexts(undefined, "one\ntwo")), {
      additions: 2,
      deletions: 0,
    });
  });
});
