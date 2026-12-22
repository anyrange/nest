import { TraceWaterfall } from "@/components/nestcn/trace-waterfall";
import type { WaterfallSpan } from "@/components/nestcn/trace-waterfall";

const spans: ReadonlyArray<WaterfallSpan> = [
  { id: "run", label: "Fix resume bug", kind: "agent", of: "claude", start: 0 },
  {
    id: "plan",
    parent: "run",
    label: "Plan",
    kind: "model",
    of: "claude",
    detail: "Opus 5.5",
    start: 0,
    end: 3800,
    cost: 0.031,
    tokens: 9200,
  },
  { id: "find", parent: "run", label: "Explore", kind: "agent", start: 3900, end: 9600 },
  {
    id: "docs",
    parent: "find",
    label: "Search the docs",
    kind: "retrieval",
    detail: "42 results",
    start: 4000,
    end: 5100,
  },
  { id: "read", parent: "find", label: "Read 6 files", kind: "tool", start: 4100, end: 4700 },
  {
    id: "sum",
    parent: "find",
    label: "Summarize",
    kind: "model",
    of: "claude",
    detail: "Haiku 5.5",
    start: 5200,
    end: 9600,
    cost: 0.004,
    tokens: 18_400,
  },
  {
    id: "edit",
    parent: "run",
    label: "Write the fix",
    kind: "model",
    of: "claude",
    detail: "Opus 5.5",
    start: 9700,
    end: 15_800,
    cost: 0.092,
    tokens: 31_000,
  },
  {
    id: "check",
    parent: "run",
    label: "pnpm typecheck",
    kind: "tool",
    start: 15_900,
    end: 18_700,
    failed: true,
  },
  {
    id: "again",
    parent: "run",
    label: "Fix the types",
    kind: "model",
    of: "claude",
    detail: "Opus 5.5",
    start: 18_800,
    end: 21_400,
    cost: 0.027,
    tokens: 33_500,
  },
  { id: "test", parent: "run", label: "pnpm test core", kind: "tool", start: 21_500 },
];

const Live = () => (
  <TraceWaterfall title="Fix resume bug" spans={spans} now={26_400} defaultClosed={["find"]} />
);

export default { "A run in progress": Live };
