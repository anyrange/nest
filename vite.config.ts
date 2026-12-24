import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

// `taste/` holds design canvases kept as they were extracted, not code of the project.
const ignored = [
  ".repos/**",
  "**/.nest/**",
  "**/.perch/**",
  "playground/*/web/dist/**",
  "pnpm-lock.yaml",
  "patches/**",
  "taste/**",
  // Written by TanStack Router's plugin.
  "**/routeTree.gen.ts",
];

export default defineConfig({
  fmt: {
    ignorePatterns: [
      ...ignored,
      // Written by `packages/components/scripts/registry.ts`, and held to it by a test.
      "packages/components/registry.json",
      "packages/components/src/styles/agent.css",
      "packages/components/public/llms.txt",
    ],
  },
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, ...ignored],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      // A `let` read by a closure before its one assignment (a process or fiber that closures
      // set up beforehand refer to) cannot become a `const` without a temporal dead zone.
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
      // Most of what it reports are annotations inference cannot replace: the overloads of an
      // arrow function (`const run: { (a): A; (b): B } = ...`), mutable state that starts empty,
      // lookup tables read with any string, and `unknown` in type guards and opaque JSON.
      "quality/no-known-value-widening": "off",
      // `...(x === undefined ? {} : { x })` is how an optional field is left out under
      // `exactOptionalPropertyTypes`, in one readonly expression. The rule wants the object built
      // by mutation in separate statements; the spellings it accepts (`? undefined :`, `&&`) are
      // the same pattern renamed.
      "quality/no-conditional-empty-object-spread": "off",
      // The codebase imports Effect's subpaths and its own service modules as namespaces
      // (`import * as Effect from "effect/Effect"`), as AGENTS.md says, after Effect and t3code.
      "import/no-namespace": "off",
    },
    overrides: [
      {
        // Printing is their job: the examples' command-line output and the repository scripts.
        files: [
          "examples/**",
          "scripts/**",
          "packages/*/scripts/**",
          "packages/*/bench/**",
          "playground/*/server/**",
          "playground/*/scripts/**",
          "playground/*/electron/**",
        ],
        rules: { "no-console": "off" },
      },
      {
        // Tests, their fakes and helpers read the JSON they are sent or answered, and the errors
        // they expect, as the shape they expect: the assertion that follows is the check.
        files: ["**/test/**"],
        rules: {
          "quality/no-unsafe-dictionary-type": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      {
        files: ["**/*.test.ts"],
        rules: {
          // A helper beside the one test that uses it reads better than one hoisted away from it.
          "unicorn/consistent-function-scoping": "off",
        },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
  // The registry's components name each other as they do in an app they are copied to.
  resolve: { alias: { "@": new URL("packages/components/src", import.meta.url).pathname } },
  test: {
    include: [
      "packages/*/test/**/*.test.{ts,tsx}",
      "examples/*/test/**/*.test.ts",
      "playground/*/test/**/*.test.ts",
    ],
    // @effect/vitest reads the suite being collected from the runner. Loaded by Node, outside
    // the runner's module graph, it gets a second copy of the runner that has no suite.
    server: { deps: { inline: ["@effect/vitest"] } },
    testTimeout: 30_000,
  },
});
