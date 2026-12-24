// This backend as files another machine can run on a bare Node: `server/main.ts` with Nest and all
// it imports in one directory. Made when a machine is first set up or updated, from the sources.
import { cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import * as NodePath from "node:path";

/** What Node runs, in the directory `bundle` makes. */
export const ENTRY = "main.js";

const here = import.meta.dirname;

/** The scripts Nest's packages start or send as they are, from beside their code. */
const SCRIPTS = [
  "provider-acp/src/mcp-bridge.js",
  "provider-pi/src/pi-extension.js",
  "machine-ssh/src/machine-find-node.sh",
  "machine-ssh/src/machine-up.js",
];

export const bundle = async (into: string): Promise<void> => {
  // Asked only here: this module is in the bundle too, where there is no such package.
  const nest = NodePath.dirname(createRequire(import.meta.url).resolve("nest"));
  const { build } = await import("vite-plus/pack");
  await build({
    config: false,
    entry: { main: NodePath.join(here, "main.ts") },
    outDir: into,
    format: "esm",
    platform: "node",
    clean: true,
    dts: false,
    logLevel: "error",
    fixedExtension: false,
    // Vite is for a window's page, which a machine does not serve.
    deps: { alwaysBundle: [/^(?!node:)/], neverBundle: [/^vite-plus/], onlyBundle: false },
  });
  await mkdir(into, { recursive: true });
  await Promise.all(
    SCRIPTS.map((script) =>
      cp(NodePath.join(nest, "../..", script), NodePath.join(into, NodePath.basename(script))),
    ),
  );
  await writeFile(NodePath.join(into, "package.json"), '{"type":"module"}\n');
};
