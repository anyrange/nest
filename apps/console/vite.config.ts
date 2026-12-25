import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";

// `@` is nestcn's source, as its own files import each other: the page runs the components of
// this repository as they are, with no installed copy to keep up.
const nestcn = fileURLToPath(new URL("../../packages/components/src", import.meta.url));

/** The Nest a page in development asks: `scripts/dev-server.ts` starts one. */
const nest = process.env["NEST_URL"] ?? "http://127.0.0.1:3000";

export default defineConfig({
  // Where the page is served is not known as it is built: a Nest may be behind a path.
  base: "./",
  plugins: [tailwindcss()],
  resolve: { alias: { "@": nestcn }, dedupe: ["react", "react-dom"] },
  server: { proxy: { "/telemetry": nest } },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "esnext",
    // A font in the stylesheet as `data:` is refused by the policy the page is served under.
    assetsInlineLimit: 0,
  },
});
