// Writes the README the npm package has: the repository's, with its links to files the package does
// not have as links to GitHub.
import { readFileSync, writeFileSync } from "node:fs";

const REPOSITORY = "https://github.com/anyrange/nest/blob/main/";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

writeFileSync(
  new URL("../packages/nest/README.md", import.meta.url),
  // Neither an address, nor a heading of the README's own, nor the license, which is beside it.
  readme.replaceAll(/\]\((?![a-z]+:|#|LICENSE\))/g, `](${REPOSITORY}`),
);
