// Writes the registry the site serves, into the built site: `dist/client/r/registry.json` and a
// file for each item. Run after `vp build`, which empties `dist/client`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { hostedFiles } from "../src/registry/build.ts";
import { items } from "../src/registry/items.ts";

const root = new URL("../", import.meta.url);
const out = new URL("dist/client/r/", root);

const files = hostedFiles(items, (path) => readFileSync(new URL(path, root), "utf8"));
mkdirSync(out, { recursive: true });
for (const [name, text] of files) {
  writeFileSync(new URL(name, out), text);
}
console.log(`wrote ${files.size} files to dist/client/r`);
