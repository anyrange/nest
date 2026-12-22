import { ContextMap } from "@/components/nestcn/context-map";
import type { ContextItem } from "@/components/nestcn/context-map";

const items: ReadonlyArray<ContextItem> = [
  { id: "system", name: "System prompt", kind: "Instructions", tokens: 6200 },
  {
    id: "agents",
    name: "AGENTS.md",
    kind: "Instructions",
    tokens: 4100,
  },
  {
    id: "mcp",
    name: "MCP servers",
    kind: "Tools",
    tokens: 11_800,
    contents: [
      { name: "github", tokens: 6400 },
      { name: "linear", tokens: 3300 },
      { name: "sentry", tokens: 2100 },
    ],
  },
  { id: "builtin", name: "Built-in tools", kind: "Tools", tokens: 7400 },
  {
    id: "runs",
    name: "Runs.ts",
    kind: "Files",
    tokens: 21_300,
    contents: [
      { name: "Lines 1 to 640", tokens: 12_900 },
      { name: "Lines 900 to 1,210", tokens: 8400 },
    ],
  },
  { id: "store", name: "Store.ts", kind: "Files", tokens: 14_600 },
  { id: "worker", name: "Worker.ts", kind: "Files", tokens: 9100 },
  { id: "git", name: "Git.ts", kind: "Files", tokens: 3200 },
  { id: "chat", name: "Messages", kind: "Conversation", tokens: 17_900 },
  { id: "thinking", name: "Reasoning", kind: "Conversation", tokens: 8600 },
  {
    id: "test",
    name: "pnpm test",
    kind: "Tool output",
    tokens: 18_200,
    contents: [
      { name: "Resume suite", tokens: 9100 },
      { name: "Store suite", tokens: 5200 },
      { name: "Worktree suite", tokens: 2600 },
      { name: "Summary", tokens: 1300 },
    ],
  },
  { id: "log", name: "git log", kind: "Tool output", tokens: 5400 },
];

const Used = () => <ContextMap items={items} limit={200_000} className="w-full max-w-2xl" />;

export default { "A session's window": Used };
