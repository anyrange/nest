// Publishes `packages/nest` and tags the version (`changeset publish`), unless the version has its
// tag on GitHub already. npm does not list a version while it reviews it, so for those minutes
// `changeset publish` alone would publish it again, and fail.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const manifest: unknown = JSON.parse(
  readFileSync(new URL("../packages/nest/package.json", import.meta.url), "utf8"),
);

if (
  typeof manifest !== "object" ||
  manifest === null ||
  !("version" in manifest) ||
  typeof manifest.version !== "string"
) {
  throw new Error("packages/nest/package.json has no version.");
}

const tag = `@anyrange/nest@${manifest.version}`;
const found = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], {
  encoding: "utf8",
});

if (found.trim() === "") {
  process.exitCode = spawnSync("changeset", ["publish"], { stdio: "inherit" }).status ?? 1;
} else {
  console.log(`${tag} is published.`);
}
