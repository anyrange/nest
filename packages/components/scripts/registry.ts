// Writes the registry: `registry.json` from `src/registry/items.ts` and what each item's file
// imports, `src/styles/agent.css` from `src/registry/tokens.ts`, and `public/llms.txt`. A test
// fails while one is out of date.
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

for (const [path, text] of outputs) {
  const url = new URL(path, root);
  if (existsSync(url) && readFileSync(url, "utf8") === text) {
    continue;
  }
  writeFileSync(url, text);
  console.log(`wrote ${path}`);
}
