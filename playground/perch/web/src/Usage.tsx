// Settings' page of usage: nestcn's, over what the runs in Perch used (`/api/usage`) and what each
// provider says is left of its plan.
import { useEffect, useMemo, useState } from "react";

import { UsagePage } from "@/components/blocks/usage-page";
import type { UsagePlan } from "@/components/blocks/usage-page";

import type { UsageReport } from "../../shared/api.ts";
import { api } from "./lib/api.ts";
import type { Catalog, Usage as PlanUsage } from "./lib/api.ts";
import { load, save } from "./lib/persist.ts";

const NUMBERS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  five: "5",
  seven: "7",
  thirty: "30",
};

/** A usage window's id as words, where its provider gives no label: `five_hour` is "5-hour". */
const windowLabel = (id: string) => {
  const words = id.split(/[_-]/).map((word) => NUMBERS[word] ?? word);
  const [count, unit, ...rest] = words;
  if (count !== undefined && unit !== undefined && /^\d+$/.test(count)) {
    return [`${count}-${unit}`, ...rest].join(" ");
  }
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const HOUR = 3_600_000;

/** How long a window is, by its id: a provider tells only when it resets. */
const windowLength = (id: string, resetsAt: string | undefined) => {
  if (id.startsWith("five_hour")) {
    return 5 * HOUR;
  }
  if (id.startsWith("seven_day")) {
    return 7 * 24 * HOUR;
  }
  if (id.startsWith("monthly") && resetsAt !== undefined) {
    const start = new Date(resetsAt);
    start.setMonth(start.getMonth() - 1);
    return Date.parse(resetsAt) - start.getTime();
  }
  return undefined;
};

const planOf = (provider: string, usage: PlanUsage): UsagePlan =>
  usage.available
    ? {
        provider,
        plan: usage.plan,
        windows: usage.windows.map(({ id, label, usedPercent, resetsAt }) => ({
          id,
          label: label ?? windowLabel(id),
          usedPercent,
          resetsAt,
          lengthMs: windowLength(id, resetsAt),
        })),
      }
    : { provider, windows: [], unavailable: usage.message };

const wordsOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Each provider's plan as it comes: one that is slow to say holds up no other. */
const usePlans = (catalog: Catalog, checks: number) => {
  const [plans, setPlans] = useState<Readonly<Record<string, UsagePlan>>>({});
  // The catalog is read again often, and its providers are asked only when who is in it changes.
  const names = catalog
    .filter((entry) => entry.available)
    .map((entry) => entry.name)
    .join("\n");
  useEffect(() => {
    let isLast = true;
    for (const provider of names === "" ? [] : names.split("\n")) {
      void api
        .planUsage(provider)
        .then(
          (usage) => planOf(provider, usage),
          (error: unknown): UsagePlan => ({ provider, windows: [], unavailable: wordsOf(error) }),
        )
        .then((plan) => {
          if (isLast) {
            setPlans((was) => ({ ...was, [provider]: plan }));
          }
        });
    }
    return () => {
      isLast = false;
    };
  }, [names, checks]);
  return useMemo(
    () => (names === "" ? [] : names.split("\n")).flatMap((provider) => plans[provider] ?? []),
    [names, plans],
  );
};

export const Usage = ({
  catalog,
  checks,
}: {
  readonly catalog: Catalog;
  /** Read again each time this changes. */
  readonly checks: number;
}) => {
  const [days, setDays] = useState(() => load("usageDays", 30));
  const [read, setRead] = useState<{ readonly days: number; readonly report: UsageReport }>();
  const [error, setError] = useState<string>();
  const plans = usePlans(catalog, checks);
  useEffect(() => {
    let isLast = true;
    void api.usage(days).then(
      (report) => {
        if (isLast) {
          setRead({ days, report });
          setError(undefined);
        }
      },
      (error_: unknown) => {
        if (isLast) {
          setError(wordsOf(error_));
        }
      },
    );
    return () => {
      isLast = false;
    };
  }, [days, checks]);
  const providers = useMemo(
    () => catalog.map(({ name, label }) => ({ id: name, name: label })),
    [catalog],
  );
  return (
    <UsagePage
      providers={providers}
      used={read?.report}
      plans={plans}
      days={days}
      onDays={(next) => {
        save("usageDays", next);
        setDays(next);
      }}
      loading={read !== undefined && read.days !== days}
      error={error}
    />
  );
};
