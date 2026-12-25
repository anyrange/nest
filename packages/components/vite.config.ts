import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// The site: every component of the registry, running. A build renders each page to a file, so
// what serves it is any static host.
export default defineConfig({
  plugins: [
    tanstackStart({
      router: {
        entry: "site/router.tsx",
        routesDirectory: "site/routes",
        generatedRouteTree: "site/routeTree.gen.ts",
        quoteStyle: "double",
        semicolons: true,
      },
      prerender: { enabled: true, crawlLinks: true, failOnError: true },
      pages: [{ path: "/404", prerender: { enabled: true, outputPath: "/404.html" } }],
    }),
    react(),
    tailwindcss(),
  ],
  resolve: { alias: { "@": fileURLToPath(new URL("src", import.meta.url)) } },
});
