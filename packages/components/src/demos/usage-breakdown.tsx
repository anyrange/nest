import { UsageBreakdown } from "@/components/nestcn/usage-breakdown";

const rows = [
  {
    id: "1",
    name: "Opus 5.5",
    provider: "claude",
    input: 4_820_000,
    output: 212_000,
    cached: 4_310_000,
    cost: 18.42,
  },
  {
    id: "2",
    name: "GPT-6.3 Astra",
    provider: "codex",
    input: 2_140_000,
    output: 96_000,
    cached: 1_520_000,
    cost: 6.07,
  },
  {
    id: "3",
    name: "Gemini 4 Carbon",
    provider: "antigravity",
    input: 1_380_000,
    output: 58_000,
    cached: 940_000,
    cost: 2.96,
  },
  {
    id: "4",
    name: "Haiku 5.5",
    provider: "claude",
    input: 910_000,
    output: 41_000,
    cached: 402_000,
    cost: 0.83,
  },
];

const Models = () => <UsageBreakdown rows={rows} />;

export default { "By model": Models };
