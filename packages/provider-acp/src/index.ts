// `nest/acp`: harnesses that speak the Agent Client Protocol: any ACP agent by its command, and
// the presets for Claude Code and Codex, which run their ACP adapters with the machine's login, and
// for Antigravity, which speaks it itself.
export {
  acp,
  antigravity,
  claude,
  codex,
  type AcpOptions,
  type AntigravityOptions,
  type ClaudeOptions,
  type CodexOptions,
} from "./Acp.ts";
export { acpRegistry, type RegistryOptions } from "./Registry.ts";
export type { Definition as HarnessDefinition } from "@nest/core/Harness";
