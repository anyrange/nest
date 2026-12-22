// Writes the registry: `registry.json` from `src/registry/items.ts` and what each item's file
// imports, `src/styles/agent.css` from `src/registry/tokens.ts`, and `public/llms.txt`. With
// `--check` it writes nothing and fails when one is out of date.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { items } from "../src/registry/items.ts";
import { registryJson, tokensCss } from "../src/registry/build.ts";
import { llmsText } from "../src/registry/llms.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

const outputs = [
  ["registry.json", registryJson(items, read)],
  ["src/styles/agent.css", tokensCss()],
  ["public/llms.txt", llmsText(items)],
] as const;

let stale = false;
for (const [path, text] of outputs) {
  const url = new URL(path, root);
  if (existsSync(url) && readFileSync(url, "utf8") === text) {
    continue;
  }
  if (process.argv.includes("--check")) {
    console.error(`${path} is out of date: run \`pnpm --filter @nest/components registry\`.`);
    stale = true;
  } else {
    writeFileSync(url, text);
    console.log(`wrote ${path}`);
  }
}
if (stale) {
  process.exitCode = 1;
}
