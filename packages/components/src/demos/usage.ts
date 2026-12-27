import type { UsagePlan } from "@/components/blocks/usage-page";
import type { UsageDayRow } from "@/lib/usage";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();

export const providers = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
  { id: "opencode", name: "OpenCode" },
];

const models = [
  { provider: "claude", model: "claude-opus-5-6", size: 9, price: 1.9 },
  { provider: "claude", model: "claude-haiku-5-5", size: 3, price: 0.3 },
  { provider: "codex", model: "gpt-6.3-astra", size: 6, price: 1.4 },
  { provider: "antigravity", model: "gemini-4-neon", size: 3, price: 0.9 },
  // A provider that tells no cost.
  { provider: "opencode", model: "default", size: 1, price: undefined },
];

/** The last `count` days, with less at the weekend and a day off here and there. */
export const usedIn = (count: number) => {
  const days = Array.from({ length: count }, (_, index) =>
    new Date(now - (count - 1 - index) * DAY).toISOString().slice(0, 10),
  );
  const rows = days.flatMap((day): ReadonlyArray<UsageDayRow> => {
    const at = Date.parse(day) / DAY;
    const weekday = new Date(day).getUTCDay();
    const busy = (weekday === 0 || weekday === 6 ? 0.25 : 1) * (1.2 + Math.sin(at / 4));
    return models.flatMap(({ provider, model, size, price }, index) => {
      const amount = Math.round(size * busy * (1 + Math.sin(at * 1.7 + index * 2.1)));
      if (amount < 1) {
        return [];
      }
      const tokens = amount * 1_000_000;
      return [
        {
          day,
          provider,
          model,
          runs: amount,
          input: tokens * 0.02,
          cacheRead: tokens * 0.93,
          cacheWrite: tokens * 0.04,
          output: tokens * 0.01,
          reasoning: tokens * 0.003,
          cost: price === undefined ? undefined : amount * price,
          uncosted: price === undefined ? tokens : 0,
        },
      ];
    });
  });
  return { days, rows };
};

export const plans: ReadonlyArray<UsagePlan> = [
  {
    provider: "claude",
    plan: "max",
    windows: [
      {
        id: "5h",
        label: "Session",
        usedPercent: 34,
        resetsAt: now + 2.7 * HOUR,
        lengthMs: 5 * HOUR,
      },
      { id: "7d", label: "Weekly", usedPercent: 68, resetsAt: now + 40 * HOUR, lengthMs: 7 * DAY },
    ],
  },
  {
    provider: "codex",
    plan: "pro",
    windows: [
      { id: "7d", label: "Weekly", usedPercent: 74, resetsAt: now + 85 * HOUR, lengthMs: 7 * DAY },
    ],
  },
  { provider: "opencode", windows: [], unavailable: "OpenCode cannot tell its plan's usage." },
];
