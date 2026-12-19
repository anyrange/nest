// `pnpm dev`: Perch's window over its backend in dev mode (Vite serves the page, edits reload it).
// pnpm does not run Electron's install script unless allowed, so the binary is fetched here the
// first time.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as NodePath from "node:path";

const require = createRequire(import.meta.url);
const root = NodePath.dirname(import.meta.dirname);
const electronDir = NodePath.dirname(require.resolve("electron/package.json"));
const pathFile = NodePath.join(electronDir, "path.txt");

if (!existsSync(pathFile)) {
  console.log("Fetching Electron's binary, once…");
  const installed = spawnSync(process.execPath, [NodePath.join(electronDir, "install.js")], {
    stdio: "inherit",
  });
  if (installed.status !== 0) {
    process.exit(installed.status ?? 1);
  }
}

const binary = NodePath.join(electronDir, "dist", readFileSync(pathFile, "utf8").trim());
const child = spawn(binary, [root, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, PERCH_DEV: "1" },
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
