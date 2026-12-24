import type { ModelProvider } from "@/components/nestcn/model-picker";

const efforts = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

/** A machine's models, for the demos. */
export const catalog: ReadonlyArray<ModelProvider> = [
  {
    id: "claude",
    name: "Claude Code",
    models: [
      { id: "claude/claude-opus-5-5", name: "Opus 5.5", efforts, defaultEffort: "high" },
      { id: "claude/claude-fable-5-2", name: "Fable 5.2", efforts, defaultEffort: "high" },
      { id: "claude/claude-sonnet-5-5", name: "Sonnet 5.5", efforts, defaultEffort: "medium" },
      { id: "claude/claude-haiku-5-5", name: "Haiku 5.5", note: "Fast" },
    ],
  },
  {
    id: "codex",
    name: "Codex",
    models: [
      {
        id: "codex/gpt-6.3-astra",
        name: "GPT-6.3 Astra",
        efforts: efforts.slice(0, 4),
        defaultEffort: "medium",
      },
    ],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    models: [
      {
        id: "antigravity/gemini-4-carbon",
        name: "Gemini 4 Carbon",
        efforts: efforts.slice(0, 3),
        defaultEffort: "medium",
      },
    ],
  },
  {
    id: "opencode",
    name: "OpenCode",
    models: [{ id: "opencode/default", name: "OpenCode's default" }],
  },
  {
    id: "pi",
    name: "Pi",
    unavailable: "Not installed",
    models: [{ id: "pi/default", name: "Pi's default" }],
  },
];
