// The published package is self-contained: nothing in its `dist/` may import a private
// `@nest/*` workspace package, which no registry has. A declaration can come to name one when a
// type is inferred across packages; give that value an explicit type.
//
// And `nest/schemas`, `nest/remote` and `nest/observability/remote` load in a browser: they and the chunks they import import
// nothing but `effect`. A module of theirs that comes to import Node (or a module that does) lands
// in their graph.
//
//   node scripts/check-dist.ts packages/nest/dist
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dist = process.argv[2];
if (dist === undefined) {
  throw new Error("Usage: node scripts/check-dist.ts <dist>");
}

/** The modules `file` imports, statically or dynamically. */
const importsOf = (file: string): Array<string> =>
  [
    ...readFileSync(file, "utf8").matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g,
    ),
  ].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

const leaks = readdirSync(dist, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.(?:js|ts)$/.test(file))
  .flatMap((file) =>
    importsOf(join(dist, file))
      .filter((specifier) => specifier.startsWith("@nest/"))
      .map((specifier) => `${join(dist, file)}  ${specifier}`),
  );

if (leaks.length > 0) {
  console.error(`dist imports private packages:\n${leaks.join("\n")}`);
  process.exit(1);
}

// What the page asks for is all beside it: `nest serve --ui` has nothing else to give.
const page = join(dist, "console", "index.html");
if (!existsSync(page)) {
  console.error(`${page} is missing: the console was not built, or not copied.`);
  process.exit(1);
}

const BROWSER_ENTRIES = ["schemas.js", "remote.js", "observability/remote.js"];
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
  console.error(`An entry for a browser imports more than effect:\n${foreign.join("\n")}`);
  process.exit(1);
}
