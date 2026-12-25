import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite-plus";

// `@` is nestcn's source, as its own files import each other: the page runs the components of
// this repository as they are, with no installed copy to keep up.
const nestcn = fileURLToPath(new URL("../../../packages/components/src", import.meta.url));

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: { alias: { "@": nestcn }, dedupe: ["react", "react-dom"] },
  build: { outDir: "dist", emptyOutDir: true, target: "esnext" },
});
