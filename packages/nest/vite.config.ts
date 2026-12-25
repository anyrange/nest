import { defineConfig } from "vite-plus";

// How the published package is built (`pnpm build`, and `prepack`). Lint, format and tests are
// configured once, in the root `vite.config.ts`.
export default defineConfig({
  pack: {
    entry: [
      "src/index.ts",
      "src/effect.ts",
      "src/core/index.ts",
      "src/core/effect.ts",
      "src/acp.ts",
      "src/pi.ts",
      "src/storage/memory.ts",
      "src/storage/sqlite.ts",
      "src/github.ts",
      "src/mcp.ts",
      "src/project/index.ts",
      "src/testing.ts",
      "src/schemas.ts",
      "src/remote.ts",
      "src/remote/ssh.ts",
      "src/observability/index.ts",
      "src/observability/remote.ts",
      "src/otlp.ts",
      "src/opentelemetry.ts",
      "src/bin.ts",
    ],
    dts: true,
    // Declarations are emitted for the private packages' sources too, so the program has them.
    tsconfig: "tsconfig.build.json",
    // `.js` and `.d.ts`, the names `publishConfig` in `package.json` has.
    fixedExtension: false,
    // The private `@nest/*` packages are devDependencies: their code and types go into `dist/`.
    // The dependencies and peer dependencies (Effect) stay imports.
    deps: { alwaysBundle: [/^@nest\//] },
    // The scripts the harnesses start as processes of their own, and those a machine is set up
    // with over SSH: found beside the bundled code that reads them.
    copy: [
      "../provider-acp/src/mcp-bridge.js",
      "../provider-pi/src/pi-extension.js",
      { from: "../remote/src/machine-find-node.sh", to: "dist/remote" },
      { from: "../remote/src/machine-up.js", to: "dist/remote" },
      // The page `nest serve --ui` serves, which its own build made before this one.
      { from: "../../apps/console/dist", to: "dist", rename: "console" },
    ],
  },
});
