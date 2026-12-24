"use client";

// What agents used: the limits of each plan, where the tokens went, and how busy the days were.
import type { ComponentProps, ReactNode } from "react";

import { ActivityGrid } from "@/components/nestcn/activity-grid";
import { UsageBreakdown } from "@/components/nestcn/usage-breakdown";
import { UsageLimits } from "@/components/nestcn/usage-limits";
import { cn } from "@/lib/utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Samples, made when the module loads: replace them with what your providers report. */
const now = Date.now();
const plans: ReadonlyArray<ComponentProps<typeof UsageLimits>> = [
  {
    provider: "claude",
    name: "Claude Code",
    plan: "Max",
    windows: [
      { id: "5h", label: "Session", usedPercent: 38, resetsAt: now + 2 * HOUR, lengthMs: 5 * HOUR },
      { id: "7d", label: "Weekly", usedPercent: 61, resetsAt: now + 3 * DAY, lengthMs: 7 * DAY },
    ],
  },
  {
    provider: "codex",
    name: "Codex",
    plan: "Pro",
    windows: [
      { id: "7d", label: "Weekly", usedPercent: 88, resetsAt: now + 1 * DAY, lengthMs: 7 * DAY },
    ],
  },
  {
    provider: "antigravity",
    name: "Antigravity",
    plan: "Pro",
    windows: [
      { id: "7d", label: "Weekly", usedPercent: 26, resetsAt: now + 5 * DAY, lengthMs: 7 * DAY },
    ],
  },
];

const models = [
  {
    id: "opus",
    name: "Opus 5.5",
    provider: "claude",
    input: 4_820_000,
    output: 212_000,
    cached: 4_310_000,
    cost: 18.42,
  },
  {
    id: "astra",
    name: "GPT-6.3 Astra",
    provider: "codex",
    input: 2_140_000,
    output: 96_000,
    cached: 1_520_000,
    cost: 6.07,
  },
  {
    id: "carbon",
    name: "Gemini 4 Carbon",
    provider: "antigravity",
    input: 1_380_000,
    output: 58_000,
    cached: 940_000,
    cost: 2.96,
  },
];

const today = Math.floor(now / DAY) * DAY;
const days = Array.from({ length: 26 * 7 }, (_, index) => ({
  date: new Date(today - (26 * 7 - 1 - index) * DAY).toISOString().slice(0, 10),
  count: Math.max(0, Math.round((Math.sin(index / 13) + Math.sin(index * 2.3) + 1.2) * 5)),
}));

const Section = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <section className="flex min-w-0 flex-col gap-4">
    <h3 className="text-[13px] font-medium">{title}</h3>
    {children}
  </section>
);

export function UsagePage({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  return (
    <div
      data-slot="usage-page"
      className={cn("@container flex min-w-0 flex-col gap-10", className)}
      {...props}
    >
      <Section title="Limits">
        <div className="grid gap-8 @2xl:grid-cols-2">
          {plans.map((plan) => (
            <UsageLimits key={plan.name} {...plan} />
          ))}
        </div>
      </Section>
      <Section title="By model">
        <UsageBreakdown rows={models} />
      </Section>
      <Section title="Runs a day">
        <ActivityGrid days={days} />
      </Section>
    </div>
  );
}
