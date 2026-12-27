// What importing each entry loads: `nest` and `nest/effect` load the core and the list of built-in
// harnesses, whose code is loaded only when one is used, so no harness package, SQLite storage,
// project loader or CLI; `nest/core` and `nest/core/effect` load modules of `packages/core` alone.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "vite-plus/test";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/**
 * What a program, run by a fresh Node process with `entry` as its argument, writes. No agent is
 * installed where it runs, so that a built-in it asks for starts none of the developer's own.
 */
const run = (program: string, entry: string) => {
  const empty = mkdtempSync(join(tmpdir(), "nest-entry-"));
  const { CLAUDE_CODE_EXECUTABLE: _own, ...env } = process.env;
  return execFileSync(process.execPath, ["--input-type=module", "-e", program, entry], {
    encoding: "utf8",
    env: { ...env, PATH: empty, HOME: empty },
  });
};

/**
 * The modules a fresh Node process resolves to import `entry`, from `src/` or by package, and
 * then to run `then` (a statement, with the module as `entry`).
 */
const graphOf = (entry: string, then = ""): ReadonlyArray<string> => {
  const program = `
    import { registerHooks } from "node:module";
    const seen = new Set();
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      seen.add(resolved.url);
      return resolved;
    } });
    const entry = await import(process.argv[1]);
    ${then}
    process.stdout.write(JSON.stringify([...seen]));
  `;
  return (JSON.parse(run(program, entry)) as Array<string>).map((url) => {
    const local = /\/packages\/([^/]+)\/src\/(.*)$/.exec(url);
    if (local !== null) {
      return `${local[1]}/${local[2]}`;
    }
    // The package of the last `node_modules`: pnpm keeps each under `.pnpm/<name>@<version>/`.
    const pkg = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url);
    return pkg === null ? url : `pkg:${pkg[1]}`;
  });
};

/**
 * Whether importing `entry` in a fresh Node process loads `node:sqlite`, which the SQLite storage
 * loads with `process.getBuiltinModule` (no import to resolve) once a store is opened.
 */
const loadsSqlite = (entry: string): boolean => {
  const program = `
    await import(process.argv[1]);
    process.stdout.write(JSON.stringify(process.moduleLoadList.includes("NativeModule sqlite")));
  `;
  return JSON.parse(run(program, entry)) as boolean;
};

/** The workspace packages `graph` loads modules of, by directory name. */
const packagesOf = (graph: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(graph.flatMap((module) => /^([a-z-]+)\//.exec(module)?.[1] ?? []))].toSorted();

/**
 * Modules of `packages/core` that only a subpath loads: the SQLite storage, the process transport.
 */
const OPTIONAL = new Set(["core/storage/sqlite.ts", "core/JsonLines.ts"]);

/** What no module `nest` loads on import may be: a harness's, SQLite, the project loader. */
const heavy = (module: string) =>
  OPTIONAL.has(module) ||
  module === "node:sqlite" ||
  module.startsWith("provider-") ||
  module.startsWith("remote/") ||
  module.startsWith("observability/") ||
  module.startsWith("nest/project/") ||
  module.startsWith("pkg:@agentclientprotocol/");

describe("entries", () => {
  it("nest loads the core and the built-ins' names, and no harness's code", () => {
    const graph = graphOf(`${SRC}index.ts`);
    assert.include(graph, "core/adapter.ts");
    assert.include(graph, "core/Nest.ts");
    assert.deepStrictEqual(packagesOf(graph), ["core", "nest"]);
    assert.deepStrictEqual(
      graph.filter((module) => module.startsWith("nest/")),
      ["nest/index.ts", "nest/Builtins.ts"],
    );
    assert.deepStrictEqual(graph.filter(heavy), []);
    assert.isFalse(loadsSqlite(`${SRC}index.ts`));
  });

  it("a Nest with the built-ins loads none of them until one is used", () => {
    const graph = graphOf(
      `${SRC}index.ts`,
      `const nest = await entry.createNest();
       await nest.close();`,
    );
    assert.deepStrictEqual(graph.filter(heavy), []);
    // Asking the catalog builds each built-in, and so loads its package.
    const asked = graphOf(
      `${SRC}index.ts`,
      `const nest = await entry.createNest({ providers: { codex: false, antigravity: false, pi: false } });
       await nest.catalog();
       await nest.close();`,
    );
    assert.include(asked, "provider-acp/Claude.ts");
    assert.notInclude(asked, "provider-pi/Pi.ts");
  });

  it("nest/effect loads the core and the built-ins' names either", () => {
    const graph = graphOf(`${SRC}effect.ts`);
    assert.deepStrictEqual(packagesOf(graph), ["core", "nest"]);
    assert.deepStrictEqual(
      graph.filter((module) => module.startsWith("nest/")),
      ["nest/effect.ts", "nest/Builtins.ts"],
    );
    assert.deepStrictEqual(graph.filter(heavy), []);
  });

  it("nest/core and nest/core/effect load modules of the core alone", () => {
    for (const entry of ["core/index.ts", "core/effect.ts"]) {
      const graph = graphOf(`${SRC}${entry}`);
      assert.deepStrictEqual(packagesOf(graph), ["core", "nest"]);
      assert.deepStrictEqual(
        graph.filter((module) => module.startsWith("nest/")),
        [`nest/${entry}`],
      );
      assert.deepStrictEqual(graph.filter(heavy), []);
    }
  });

  it("nest/opentelemetry alone loads OpenTelemetry's API, and no more of it", () => {
    const own = graphOf(`${SRC}opentelemetry.ts`);
    assert.deepStrictEqual(packagesOf(own), ["core", "nest"]);
    assert.include(own, "pkg:@opentelemetry/api");
    assert.deepStrictEqual(own.filter(heavy), []);
    for (const entry of ["index.ts", "effect.ts", "otlp.ts", "observability/index.ts"]) {
      const graph = graphOf(`${SRC}${entry}`);
      assert.isFalse(
        graph.some((module) => module.startsWith("pkg:@opentelemetry/")),
        entry,
      );
    }
  });

  it("nest/schemas and nest/remote load no module of Node's, and nothing that does", () => {
    for (const [entry, modules] of [
      ["schemas.ts", ["core/Events.ts", "core/Store.ts", "core/Harness.ts"]],
      ["remote.ts", ["core/connect.ts", "core/Remote.ts", "core/Store.ts"]],
    ] as const) {
      const graph = graphOf(`${SRC}${entry}`);
      assert.deepStrictEqual(packagesOf(graph), ["core", "nest"]);
      assert.includeMembers([...graph], [...modules]);
      assert.deepStrictEqual(
        graph.filter(
          (module) =>
            module.startsWith("node:") || (module.startsWith("pkg:") && module !== "pkg:effect"),
        ),
        [],
      );
    }
  });

  it("nest/observability/remote loads no module of Node's, nor what keeps telemetry", () => {
    const graph = graphOf(`${SRC}observability/remote.ts`);
    assert.include(graph, "observability/connect.ts");
    assert.deepStrictEqual(
      graph.filter(
        (module) =>
          module.startsWith("node:") ||
          module.startsWith("observability/storage/") ||
          (module.startsWith("pkg:") && module !== "pkg:effect"),
      ),
      [],
    );
  });

  it("each subpath loads what it is for", () => {
    assert.include(graphOf(`${SRC}observability/index.ts`), "observability/storage/sqlite.ts");
    assert.include(graphOf(`${SRC}acp.ts`), "provider-acp/Acp.ts");
    assert.include(graphOf(`${SRC}storage/memory.ts`), "core/storage/memory.ts");
    assert.include(graphOf(`${SRC}storage/sqlite.ts`), "core/storage/sqlite.ts");
    // Loaded when a store is opened, not on import.
    assert.isFalse(loadsSqlite(`${SRC}storage/sqlite.ts`));
    // Nor does Postgres's load `pg`, which its host may not have.
    assert.notInclude(graphOf(`${SRC}storage/postgres.ts`).join(" "), "pkg:pg");
    // The project convention keeps its store in SQLite.
    assert.include(graphOf(`${SRC}project/index.ts`), "core/storage/sqlite.ts");
  });
});
