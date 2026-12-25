import { acp } from "nest/acp";
import { defineConfig } from "nest/project";

// Claude Code, Codex, Antigravity and Pi are built in; the config says only what differs.
export default defineConfig({
  providers: {
    // Any ACP agent, by its command: OpenCode here.
    opencode: acp({
      command: "npx",
      args: ["-y", "opencode-ai@1.19.6", "acp"],
      label: "OpenCode",
    }),
  },
  // Tried in order: Codex takes over when Claude is out of quota, signed out or down, then Pi.
  model: [
    { provider: "claude", model: "claude-sonnet-5-5" },
    { provider: "codex", model: "default" },
    { provider: "pi", model: "default" },
  ],
});
