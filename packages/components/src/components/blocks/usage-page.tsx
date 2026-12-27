"use client";

// What agents used, as a page: cost and tokens by day, provider and model over a range, and what is
// left of each plan. A provider picked from the list narrows all that is on the page.
import { useMemo, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { UsageBreakdown } from "@/components/nestcn/usage-breakdown";
import type { UsageRow } from "@/components/nestcn/usage-breakdown";
import { UsageChart } from "@/components/nestcn/usage-chart";
import { formatWhen, UsageForecast } from "@/components/nestcn/usage-forecast";
import { UsageLimit } from "@/components/nestcn/usage-limits";
import type { UsageWindow } from "@/components/nestcn/usage-limits";
import { UsageSplit } from "@/components/nestcn/usage-split";
import { useNow } from "@/hooks/use-now";
import { formatCost, formatTokens, plural } from "@/lib/agent-format";
import {
  allInput,
  allTokens,
  forecastUsage,
  groupUsage,
  providerColors,
  sumUsage,
} from "@/lib/usage";
import type { UsageDayRow, UsageSum } from "@/lib/usage";
import { cn } from "@/lib/utils";

/** What was used in a range of days. */
export interface UsageRange {
  /** Every day of it, oldest first. */
  readonly days: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<UsageDayRow>;
}

/** One provider's plan, as it was read. */
export interface UsagePlan {
  readonly provider: string;
  readonly plan?: string | undefined;
  readonly windows: ReadonlyArray<UsageWindow>;
  /** Why there are none. */
  readonly unavailable?: string | undefined;
}

type Measure = "cost" | "tokens";

function Segments<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: ReadonlyArray<readonly [T, string]>;
  readonly onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex rounded-lg bg-foreground/5 p-0.5">
      {options.map(([id, text]) => (
        <button
          key={id}
          type="button"
          aria-pressed={id === value}
          onClick={() => onChange(id)}
          className="h-7 rounded-md px-3 text-[13px] whitespace-nowrap text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-foreground/10 aria-pressed:text-foreground"
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** A title at the side and what it is of beside it; one over the other where it is narrow. */
const Section = ({
  title,
  detail,
  children,
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly children: ReactNode;
}) => (
  <section className="grid gap-x-10 gap-y-4 @3xl:grid-cols-[15rem_minmax(0,1fr)]">
    <div className="flex flex-col gap-1 text-[13px]">
      <h3 className="flex items-center gap-2 font-medium">{title}</h3>
      {detail === undefined ? null : <p className="text-muted-foreground">{detail}</p>}
    </div>
    <div className="min-w-0">{children}</div>
  </section>
);

const Note = ({ children }: { readonly children: ReactNode }) => (
  <p className="text-[13px] text-muted-foreground">{children}</p>
);

const amountOf = (sum: UsageSum | undefined, measure: Measure) =>
  sum === undefined ? 0 : measure === "cost" ? (sum.cost ?? 0) : allTokens(sum);

const toRow = (id: string, name: string, sum: UsageSum, provider?: string): UsageRow => ({
  id,
  name,
  provider,
  input: allInput(sum),
  output: sum.output,
  cached: sum.cacheRead,
  cost: sum.cost,
});

const longDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/** Those who used something, and what each used on each day. */
const splitUsage = (range: UsageRange, names: ReadonlyMap<string, string>, measure: Measure) => {
  const byProvider = groupUsage(range.rows, (row) => row.provider);
  const cells = groupUsage(range.rows, (row) => `${row.day}/${row.provider}`);
  // In the order they are set up, which another range or measure leaves as it is.
  const providers = [...new Set([...names.keys(), ...byProvider.keys()])].flatMap((id) => {
    const sum = byProvider.get(id);
    return sum === undefined ? [] : [{ id, sum }];
  });
  const periods = range.days.map((day) => ({
    day,
    values: Object.fromEntries(
      providers.map(({ id }) => [id, amountOf(cells.get(`${day}/${id}`), measure)]),
    ),
  }));
  return { providers, periods };
};

function ProviderPick({
  id,
  name,
  color,
  runs,
  amount,
  part,
  isPicked,
  isAside,
  onPick,
  onOver,
}: {
  readonly id: string;
  readonly name: string;
  readonly color: string | undefined;
  readonly runs: number;
  readonly amount: string;
  readonly part: string | undefined;
  readonly isPicked: boolean;
  /** Another one is picked. */
  readonly isAside: boolean;
  readonly onPick: () => void;
  readonly onOver: (isOver: boolean) => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={isPicked}
      title={isPicked ? "Show every provider" : "Show this provider alone"}
      onClick={onPick}
      onPointerEnter={() => onOver(true)}
      onPointerLeave={() => onOver(false)}
      onFocus={() => onOver(true)}
      onBlur={() => onOver(false)}
      className={cn(
        "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 rounded-lg px-2 py-2 text-left text-[13px] outline-none transition-[opacity,background-color] hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-foreground/8",
        isAside && "opacity-55 hover:opacity-100",
      )}
    >
      <ProviderIcon of={id} />
      <span className="flex min-w-0 items-center gap-2 font-medium">
        <span className="truncate">{name}</span>
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-[2px]"
          style={{ background: color }}
        />
      </span>
      <span className="text-right font-medium tabular-nums">{amount}</span>
      <span className="col-start-2 text-xs text-muted-foreground">{plural(runs, "run")}</span>
      <span className="text-right text-xs text-muted-foreground tabular-nums">{part}</span>
    </button>
  );
}

function Breakdown({
  rows,
  measure,
}: {
  readonly rows: ReadonlyArray<UsageDayRow>;
  readonly measure: Measure;
}) {
  const [by, setBy] = useState<"model" | "day">("model");
  const shown =
    by === "model"
      ? [...groupUsage(rows, (row) => `${row.provider}/${row.model}`)].map(([key, sum]) => {
          const cut = key.indexOf("/");
          return toRow(key, key.slice(cut + 1), sum, key.slice(0, cut));
        })
      : [...groupUsage(rows, (row) => row.day)]
          .toSorted(([a], [b]) => b.localeCompare(a))
          .map(([day, sum]) => toRow(day, longDay(day), sum));
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[13px] font-medium">Breakdown</h3>
        <Segments
          label="Breakdown by"
          value={by}
          options={[
            ["model", "Model"],
            ["day", "Day"],
          ]}
          onChange={setBy}
        />
      </div>
      <UsageBreakdown
        rows={shown}
        heading={by === "model" ? "Model" : "Day"}
        by={measure}
        inOrder={by === "day"}
      />
    </section>
  );
}

function Used({
  range,
  measure,
  names,
  colors,
}: {
  readonly range: UsageRange;
  readonly measure: Measure;
  readonly names: ReadonlyMap<string, string>;
  readonly colors: ReadonlyMap<string, string>;
}) {
  const [picked, setPicked] = useState<string>();
  const [over, setOver] = useState<string>();
  const [scale, setScale] = useState<"amount" | "share">("amount");
  const { providers, periods } = useMemo(
    () => splitUsage(range, names, measure),
    [range, names, measure],
  );
  if (providers.length === 0) {
    return <Note>Nothing ran in the last {plural(range.days.length, "day")}.</Note>;
  }
  const format = measure === "cost" ? formatCost : formatTokens;
  // One picked in another range may have nothing in this one.
  const only = providers.some(({ id }) => id === picked) ? picked : undefined;
  const rows = only === undefined ? range.rows : range.rows.filter((row) => row.provider === only);
  const total = sumUsage(rows);
  const whole = amountOf(sumUsage(range.rows), measure);
  const tokens = allTokens(total);
  const isUntold = measure === "cost" && total.cost === undefined;
  return (
    <div className="flex flex-col gap-12">
      <div className="grid gap-x-10 gap-y-8 @3xl:grid-cols-[15rem_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <div className="flex flex-col gap-1 text-[13px] text-muted-foreground">
            <p className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">
              {isUntold ? "Not told" : format(amountOf(total, measure))}
            </p>
            <p>
              {plural(total.runs, "run")}
              {measure === "cost" && !isUntold ? ", as providers estimate it" : null}
            </p>
            {measure === "cost" && total.uncosted > 0 ? (
              <p>{formatTokens(total.uncosted)} tokens came with no cost</p>
            ) : null}
          </div>
          <div role="group" aria-label="Providers" className="-mx-2 flex flex-col gap-0.5">
            {providers.map(({ id, sum }) => {
              const amount = amountOf(sum, measure);
              const hasNone = measure === "cost" && sum.cost === undefined;
              return (
                <ProviderPick
                  key={id}
                  id={id}
                  name={names.get(id) ?? id}
                  color={colors.get(id)}
                  runs={sum.runs}
                  amount={hasNone ? "Not told" : format(amount)}
                  part={
                    hasNone || whole === 0 ? undefined : `${((amount / whole) * 100).toFixed(1)}%`
                  }
                  isPicked={only === id}
                  isAside={only !== undefined && only !== id}
                  onPick={() => setPicked(only === id ? undefined : id)}
                  onOver={(isOver) => setOver(isOver ? id : undefined)}
                />
              );
            })}
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Note>
              {scale === "share"
                ? "How each day splits between providers"
                : measure === "cost"
                  ? "Cost by day"
                  : "Tokens by day"}
            </Note>
            <Segments
              label="Scale"
              value={scale}
              options={[
                ["amount", "Amount"],
                ["share", "Share"],
              ]}
              onChange={setScale}
            />
          </div>
          {whole === 0 ? (
            <Note>
              {measure === "cost"
                ? "No provider told a cost for these runs."
                : "No provider told what these runs used."}
            </Note>
          ) : (
            <UsageChart
              periods={periods}
              series={providers.map(({ id }) => ({
                id,
                name: names.get(id) ?? id,
                color: colors.get(id) ?? "var(--muted-foreground)",
              }))}
              share={scale === "share"}
              focus={over ?? only}
              format={format}
            />
          )}
        </div>
      </div>
      {tokens === 0 ? null : (
        <Section
          title="Tokens by type"
          detail={`${formatTokens(tokens)}, ${((total.cacheRead / tokens) * 100).toFixed(1)}% read from cache`}
        >
          <UsageSplit
            format={formatTokens}
            parts={[
              { id: "input", label: "Input", value: total.input },
              { id: "read", label: "Cache read", value: total.cacheRead },
              { id: "write", label: "Cache write", value: total.cacheWrite },
              { id: "thinking", label: "Thinking", value: total.reasoning },
              {
                id: "output",
                label: total.reasoning > 0 ? "Other output" : "Output",
                value: total.output - total.reasoning,
              },
            ]}
          />
        </Section>
      )}
      <Breakdown rows={rows} measure={measure} />
    </div>
  );
}

/** What a plan's windows come to, in a line: the first to run out, or that none does. */
const useVerdict = (windows: ReadonlyArray<UsageWindow>): string | undefined => {
  const now = useNow(true, 30_000);
  const spent = windows.find(({ usedPercent }) => usedPercent >= 100);
  if (spent !== undefined) {
    return `${spent.label} is used up`;
  }
  const forecasts = windows.flatMap(({ label, ...window }) => {
    const forecast = forecastUsage(window, now);
    return forecast === undefined ? [] : [{ label, emptyAt: forecast.emptyAt ?? Infinity }];
  });
  const [first] = forecasts.toSorted((a, b) => a.emptyAt - b.emptyAt);
  return first === undefined
    ? undefined
    : first.emptyAt === Infinity
      ? "Enough at this pace"
      : `${first.label} runs out ${formatWhen(first.emptyAt, now)} at this pace`;
};

function Plan({
  plan,
  name,
  color,
  isForecast,
}: {
  readonly plan: UsagePlan;
  readonly name: string;
  readonly color: string | undefined;
  readonly isForecast: boolean;
}) {
  const verdict = useVerdict(plan.windows);
  const Window = isForecast ? UsageForecast : UsageLimit;
  return (
    <Section
      title={
        <>
          <ProviderIcon of={plan.provider} />
          {name}
          {plan.plan === undefined ? null : (
            <span className="font-normal text-muted-foreground capitalize">{plan.plan}</span>
          )}
        </>
      }
      detail={verdict}
    >
      {plan.windows.length === 0 ? (
        <Note>{plan.unavailable ?? "No limits to show"}</Note>
      ) : (
        <div className="grid gap-x-10 gap-y-6 @xl:grid-cols-2">
          {plan.windows.map((window) => (
            <Window key={window.id} window={window} color={color} />
          ))}
        </div>
      )}
    </Section>
  );
}

export function UsagePage({
  providers,
  used,
  plans,
  days,
  ranges = [7, 30, 90],
  onDays,
  loading = false,
  error,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** All there are, in the order they are listed. */
  providers: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  /** Left out until it is read. */
  used?: UsageRange | undefined;
  /** Those read so far. */
  plans: ReadonlyArray<UsagePlan>;
  /** The range asked for, in days. */
  days: number;
  ranges?: ReadonlyArray<number> | undefined;
  onDays: (days: number) => void;
  /** Another range is being read: what is shown is the one before. */
  loading?: boolean | undefined;
  /** Why `used` could not be read. */
  error?: ReactNode;
}) {
  const [tab, setTab] = useState<Measure | "limits">("cost");
  const [detail, setDetail] = useState<"now" | "forecast">("now");
  const names = useMemo(() => new Map(providers.map(({ id, name }) => [id, name])), [providers]);
  const colors = useMemo(
    () =>
      providerColors([
        ...new Set([...names.keys(), ...(used?.rows.map(({ provider }) => provider) ?? [])]),
      ]),
    [names, used],
  );
  // A plan that tells its limits comes before those that say why they do not.
  const told = plans.toSorted(
    (a, b) => Number(a.windows.length === 0) - Number(b.windows.length === 0),
  );
  return (
    <div data-slot="usage-page" className={cn("@container min-w-0", className)} {...props}>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-3">
        <Segments
          label="Show"
          value={tab}
          options={[
            ["cost", "Cost"],
            ["tokens", "Tokens"],
            ["limits", "Limits"],
          ]}
          onChange={setTab}
        />
        {tab === "limits" ? (
          <Segments
            label="Detail"
            value={detail}
            options={[
              ["now", "Now"],
              ["forecast", "Forecast"],
            ]}
            onChange={setDetail}
          />
        ) : (
          <Segments
            label="Range"
            value={days}
            options={ranges.map((range) => [range, `${range} days`] as const)}
            onChange={onDays}
          />
        )}
      </div>
      {tab === "limits" ? (
        <div className="flex flex-col gap-8 [&>*+*]:border-t [&>*+*]:border-border [&>*+*]:pt-8">
          {told.length === 0 ? <Note>No limits read yet.</Note> : null}
          {told.map((plan) => (
            <Plan
              key={plan.provider}
              plan={plan}
              name={names.get(plan.provider) ?? plan.provider}
              color={colors.get(plan.provider)}
              isForecast={detail === "forecast"}
            />
          ))}
        </div>
      ) : error !== undefined ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : used === undefined ? (
        <Note>Adding up the runs…</Note>
      ) : (
        <div
          aria-busy={loading}
          className={cn(
            "transition-opacity motion-reduce:transition-none",
            loading && "opacity-50",
          )}
        >
          <Used range={used} measure={tab} names={names} colors={colors} />
        </div>
      )}
    </div>
  );
}
