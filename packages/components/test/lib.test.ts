import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vite-plus/test";

import {
  formatAgo,
  formatCost,
  formatDuration,
  formatElapsed,
  formatTokens,
  summarizeActivity,
} from "../src/lib/agent-format.ts";
import { parseAnsi } from "../src/lib/ansi.ts";
import { allocate, squarify } from "../src/lib/context-layout.ts";
import { markdownBlocks } from "../src/lib/markdown-blocks.ts";
import { countFile, diffTexts, parsePatch } from "../src/lib/patch.ts";
import { allTokens, forecastUsage, providerColors, sumUsage } from "../src/lib/usage.ts";

describe("agent-format", () => {
  it("writes durations", () => {
    expect([840, 999.6, 4200, 59_700, 78_000, 7_500_000, 90_000_000].map(formatDuration)).toEqual([
      "840ms",
      "1.0s",
      "4.2s",
      "1m",
      "1m 18s",
      "2h 5m",
      "1d 1h",
    ]);
    expect(formatElapsed(4900)).toBe("4s");
  });

  it("writes tokens, cost and age", () => {
    expect([840, 12_400, 999_950, 1_200_000, 1_745_000_000].map(formatTokens)).toEqual([
      "840",
      "12.4k",
      "1M",
      "1.2M",
      "1.7B",
    ]);
    expect([0, 0.0004, 0.004, 12.4, 2320.5].map(formatCost)).toEqual([
      "$0.00",
      "<$0.001",
      "$0.004",
      "$12.40",
      "$2,320.50",
    ]);
    expect(formatAgo(0, 10_000)).toBe("now");
    expect(formatAgo(0, 3 * 3_600_000)).toBe("3h");
  });
});

describe("patch", () => {
  it("reads files, renames and numbers", () => {
    const [file] = parsePatch(
      [
        "diff --git a/old.ts b/new.ts",
        "rename from old.ts",
        "rename to new.ts",
        "--- a/old.ts",
        "+++ b/new.ts",
        "@@ -3,3 +3,3 @@",
        " same",
        "--- a comment in SQL",
        "+after",
        " same",
      ].join("\n"),
    );
    expect(file).toMatchObject({ path: "new.ts", oldPath: "old.ts", binary: false });
    // A removed line that starts with two dashes is no header.
    expect(file?.hunks[0]?.lines.map(({ kind, old, new: now }) => [kind, old, now])).toEqual([
      ["context", 3, 3],
      ["remove", 4, undefined],
      ["add", undefined, 4],
      ["context", 5, 5],
    ]);
    expect(file === undefined ? undefined : countFile(file)).toEqual({
      additions: 1,
      deletions: 1,
    });
  });

  it("keeps a blank last line of a file, and reads the names git quotes", () => {
    const files = parsePatch(
      [
        String.raw`diff --git "a/caf\303\251.txt" "b/a \"b\"\t\303\251.txt"`,
        String.raw`rename from "caf\303\251.txt"`,
        "@@ -1,2 +1,2 @@",
        "-a",
        "+b",
        " ",
        "diff --git a/b.txt b/b.txt",
        "@@ -1 +1,2 @@",
        " a",
        "+b",
        "",
      ].join("\n"),
    );
    expect(files.map(({ path, oldPath }) => [path, oldPath])).toEqual([
      ['a "b"\té.txt', "café.txt"],
      ["b.txt", undefined],
    ]);
    expect(files.map(({ hunks }) => hunks[0]?.lines.length)).toEqual([3, 2]);
  });

  it("puts what was removed before what took its place", () => {
    const { lines } = diffTexts("a\nb\nc", "a\nB\nc");
    expect(lines.map(({ kind, text }) => `${kind} ${text}`)).toEqual([
      "context a",
      "remove b",
      "add B",
      "context c",
    ]);
  });
});

describe("ansi", () => {
  it("keeps the text and the colors, and drops every other escape", () => {
    expect(parseAnsi("\u001B[2K\u001B[32mok\u001B[0m done\u001B(B\u001B7.")).toEqual([
      [{ text: "ok", color: "green" }, { text: " done" }, { text: "." }],
    ]);
  });

  it("takes gray as a color, which another or the default ends", () => {
    const [line = []] = parseAnsi(
      "\u001B[90ma\u001B[39mb\u001B[90mc\u001B[31md\u001B[90me\u001B[38;5;208mf",
    );
    expect(line.map(({ text, color, dim }) => [text, color, dim])).toEqual([
      ["a", "gray", undefined],
      ["b", undefined, undefined],
      ["c", "gray", undefined],
      ["d", "red", undefined],
      ["e", "gray", undefined],
      ["f", undefined, undefined],
    ]);
  });
});

describe("context-layout", () => {
  it("gives each weight its share of the area, inside the frame and apart", () => {
    const frame = { x: 10, y: 0, width: 160, height: 90 };
    const weights = [50, 30, 0, 12, 8];
    const rects = squarify(weights, frame);
    for (const [index, { x, y, width, height }] of rects.entries()) {
      expect(width * height).toBeCloseTo((160 * 90 * (weights[index] ?? 0)) / 100);
      expect(x).toBeGreaterThanOrEqual(10);
      expect(x + width).toBeLessThanOrEqual(170.0001);
      expect(y + height).toBeLessThanOrEqual(90.0001);
      for (const other of rects.slice(index + 1)) {
        const across = Math.min(x + width, other.x + other.width) - Math.max(x, other.x);
        const down = Math.min(y + height, other.y + other.height) - Math.max(y, other.y);
        expect(Math.min(across, down)).toBeLessThan(0.0001);
      }
    }
  });

  it("shares out every cell, and one at least to whatever has any", () => {
    expect(allocate([1, 999, 0], 10)).toEqual([1, 9, 0]);
    expect(allocate([1, 1, 1], 10).reduce((total, cells) => total + cells, 0)).toBe(10);
    expect(allocate([1, 1, 1], 2).reduce((total, cells) => total + cells, 0)).toBe(2);
    expect(allocate([0, 0], 10)).toEqual([0, 0]);
  });
});

describe("summarizeActivity", () => {
  it("names two files, counts more, and never numbers one it has no name for", () => {
    const read = (target?: string) => ({ kind: "read", target });
    expect(summarizeActivity([read("src/a.ts"), read("src/a.ts"), read("src/b.ts")])).toBe(
      "Read a.ts and b.ts",
    );
    expect(summarizeActivity([read()])).toBe("Read a file");
    expect(summarizeActivity([read(), read()])).toBe("Read 2 files");
    expect(summarizeActivity([read("src/a.ts"), read(), { kind: "edit" }])).toBe(
      "Read 2 files and edited a file",
    );
  });
});

describe("markdown-blocks", () => {
  const html = (text: string) =>
    renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, text));
  const texts = [
    "One.\n\nTwo\nlines.\n\n# Three\n\n**Four** and `five`.\n",
    "- a\n\n- b\n\n  still b\n\nAfter.\n\n1. x\n\n2. y\n\n   ```ts\n   const a = 1;\n\nEnd.",
    "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nText\n\n~~~\nplain\n\n```\nin it\n~~~\n\nMore",
    "| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter | it\n\n> quote\n\n> another\n\nText\n===\n\n---\n\nEnd",
    "See [this] and a note[^1].\n\nMore.\n\n[this]: https://example.com\n\n[^1]: Said here.\n",
    "```md\nIn it:\n\n    ```\n\nstill in it\n```\n\nAfter",
    "Text\n\n<!-- a\n\ncomment -->\n\n    indented\n\n    code\n\nEnd\n\n\n\nof it",
  ];

  it("reads as the whole text does, at every length of it", () => {
    for (const text of texts) {
      for (let length = 1; length <= text.length; length++) {
        const part = text.slice(0, length);
        const blocks = markdownBlocks(part);
        expect(blocks.join("")).toBe(part);
        expect(blocks.map(html).join("").replaceAll(/\s+/g, "")).toBe(
          html(part).replaceAll(/\s+/g, ""),
        );
      }
    }
  });

  it("leaves the blocks before the last as they were while text is added", () => {
    const text = "One.\n\nTwo.\n\n```\na\n\nb\n```\n\nThree.";
    let before: ReadonlyArray<string> = [];
    for (let length = 1; length <= text.length; length++) {
      const blocks = markdownBlocks(text.slice(0, length));
      expect(blocks.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      before = blocks;
    }
    expect(before).toHaveLength(4);
  });
});

describe("usage", () => {
  const row = {
    day: "2026-06-14",
    provider: "claude",
    model: "opus",
    runs: 1,
    input: 1,
    cacheRead: 8,
    cacheWrite: 1,
    output: 2,
    reasoning: 1,
    uncosted: 0,
  };

  it("keeps a cost nobody told apart from one of nothing", () => {
    expect(sumUsage([row, row]).cost).toBeUndefined();
    expect(sumUsage([row, { ...row, cost: 0.5 }]).cost).toBe(0.5);
    expect(allTokens(sumUsage([row, row]))).toBe(24);
  });

  it("gives a provider one color whatever others there are", () => {
    const alone = providerColors(["claude"]).get("claude");
    const all = providerColors(["pi", "codex", "claude-work", "claude", "goose"]);
    expect(providerColors(["pi", "codex", "claude"]).get("claude")).toBe(alone);
    expect(new Set(all.values()).size).toBe(5);
  });

  it("tells where a window ends up at its average pace", () => {
    const hour = 3_600_000;
    const week = { resetsAt: 168 * hour, lengthMs: 168 * hour };
    const half = forecastUsage({ ...week, usedPercent: 25 }, 84 * hour);
    expect(half?.leftAtReset).toBeCloseTo(50);
    expect(half?.emptyAt).toBeUndefined();
    expect(forecastUsage({ ...week, usedPercent: 80 }, 84 * hour)?.emptyAt).toBe(105 * hour);
    expect(forecastUsage({ ...week, usedPercent: 100 }, 84 * hour)?.emptyAt).toBe(84 * hour);
    expect(forecastUsage({ ...week, usedPercent: 1 }, hour)).toBeUndefined();
    expect(forecastUsage({ usedPercent: 50 }, hour)).toBeUndefined();
  });
});
