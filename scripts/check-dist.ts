// The published package is self-contained: nothing in its `dist/` may import a private
// `@nest/*` workspace package, which no registry has. A declaration can come to name one when a
// type is inferred across packages; give that value an explicit type.
//
// And `nest/schemas` and `nest/remote` load in a browser: they and the chunks they import import
// nothing but `effect`. A module of theirs that comes to import Node (or a module that does) lands
// in their graph.
//
//   node scripts/check-dist.ts packages/nest/dist
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dist = process.argv[2];
if (dist === undefined) {
  throw new Error("Usage: node scripts/check-dist.ts <dist>");
}

const PRIVATE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']@nest\/[^"']+["']/g;

const leaks = readdirSync(dist, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.(?:js|ts)$/.test(file))
  .flatMap((file) =>
    readFileSync(join(dist, file), "utf8")
      .split("\n")
      .flatMap((line, index) =>
        (line.match(PRIVATE) ?? []).map((found) => `${join(dist, file)}:${index + 1}  ${found}`),
      ),
  );

if (leaks.length > 0) {
  console.error(`dist imports private packages:\n${leaks.join("\n")}`);
  process.exit(1);
}

/** The modules `file` imports, statically or dynamically. */
const importsOf = (file: string): Array<string> =>
  [
    ...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g),
  ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

const BROWSER_ENTRIES = ["schemas.js", "remote.js"];
const seen = new Set<string>();
const foreign: Array<string> = [];
const visit = (file: string) => {
  if (seen.has(file)) {
    return;
  }
  seen.add(file);
  for (const specifier of importsOf(file)) {
    if (specifier.startsWith(".")) {
      visit(join(dirname(file), specifier));
    } else if (specifier !== "effect" && !specifier.startsWith("effect/")) {
      foreign.push(`${file}  ${specifier}`);
    }
  }
};
for (const entry of BROWSER_ENTRIES) {
  visit(join(dist, entry));
}

if (foreign.length > 0) {
  console.error(`nest/schemas or nest/remote imports more than effect:\n${foreign.join("\n")}`);
  process.exit(1);
}
