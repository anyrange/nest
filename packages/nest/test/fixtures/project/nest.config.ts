import { fileURLToPath } from "node:url";

import { acp } from "../../../src/acp.ts";
import { defineConfig } from "../../../src/project/index.ts";

export default defineConfig({
  harnesses: {
    fake: acp({
      command: process.execPath,
      args: [fileURLToPath(new URL("../fake-acp-agent.ts", import.meta.url))],
      label: "Fake",
    }),
  },
  models: ["fake/sonnet"],
});
