"use client";

// Any value as a tree that opens: a tool's input, its output, a typed result. It copies as JSON.
import type { ComponentProps, ReactNode } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { ScrollBox } from "@/components/nestcn/scroll-box";
import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

const toJson = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    // One that holds itself, or a bigint.
    return String(value);
  }
};

/** How many entries of one list show: more would be drawn to be scrolled past. */
const MOST = 100;

/** Whether there is something inside it to open, and it is not one it is already inside. */
const opens = (value: unknown, within: ReadonlyArray<object>): value is object =>
  isObject(value) && !within.includes(value) && Object.keys(value).length > 0;

function Scalar({ value }: { readonly value: unknown }) {
  if (typeof value === "string") {
    return <span className="break-words whitespace-pre-wrap">{value === "" ? '""' : value}</span>;
  }
  return (
    <span
      className={cn(
        "tabular-nums",
        value === null || value === undefined
          ? "text-muted-foreground"
          : "text-blue-600 dark:text-blue-400",
      )}
    >
      {String(value)}
    </span>
  );
}

function Entry({
  name,
  value,
  depth,
  openTo,
  within,
  beside,
}: {
  readonly name: string;
  readonly value: unknown;
  readonly depth: number;
  readonly openTo: number;
  readonly within: ReadonlyArray<object>;
  /** Whether an entry beside it opens, so that this one leaves room for the chevron it lacks. */
  readonly beside: boolean;
}) {
  const key: ReactNode = <span className="shrink-0 text-muted-foreground">{name}</span>;
  if (!opens(value, within)) {
    return (
      <div className={cn("flex min-w-0 gap-2 py-0.5", beside && "pl-5")}>
        {key}
        <span className="min-w-0">
          {isObject(value) ? (
            <span className="text-muted-foreground">
              {within.includes(value) ? "itself again" : Array.isArray(value) ? "[]" : "{}"}
            </span>
          ) : (
            <Scalar value={value} />
          )}
        </span>
      </div>
    );
  }
  const entries = Object.entries(value);
  const size = Array.isArray(value)
    ? plural(entries.length, "item")
    : plural(entries.length, "field");
  return (
    <Fold defaultOpen={depth < openTo}>
      <FoldTrigger className="w-full py-0.5">
        <span className="grid size-3.5 place-items-center">
          <FoldChevron className="size-3" />
        </span>
        {key}
        <span className="truncate text-muted-foreground/80">{size}</span>
      </FoldTrigger>
      <FoldContent className="ml-1.75 border-l border-border pl-3">
        <Entries entries={entries} depth={depth + 1} openTo={openTo} within={[...within, value]} />
      </FoldContent>
    </Fold>
  );
}

function Entries({
  entries,
  ...rest
}: {
  readonly entries: ReadonlyArray<readonly [string, unknown]>;
  readonly depth: number;
  readonly openTo: number;
  readonly within: ReadonlyArray<object>;
}) {
  const shown = entries.slice(0, MOST);
  const beside = shown.some(([, value]) => opens(value, rest.within));
  return (
    <>
      {shown.map(([name, value]) => (
        <Entry key={name} name={name} value={value} beside={beside} {...rest} />
      ))}
      {entries.length > MOST ? (
        <p className={cn("py-0.5 text-muted-foreground", beside && "pl-5")}>
          {entries.length - MOST} more, in the copy
        </p>
      ) : null}
    </>
  );
}

export function DataView({
  value,
  label,
  openTo = 1,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  value: unknown;
  /** What it is: "Input", "Result". */
  label?: ReactNode;
  /** How many levels are open at first. */
  openTo?: number | undefined;
}) {
  return (
    <div
      data-slot="data-view"
      className={cn("min-w-0 rounded-xl bg-muted text-xs", className)}
      {...props}
    >
      <div className="flex h-8 items-center justify-between gap-2 pr-1 pl-3.5">
        <span className="truncate text-muted-foreground">{label}</span>
        <CopyButton text={toJson(value)} />
      </div>
      <ScrollBox className="max-h-96 px-3.5 pb-2.5 font-mono leading-5">
        {isObject(value) ? (
          <Entries entries={Object.entries(value)} depth={1} openTo={openTo} within={[value]} />
        ) : (
          <Scalar value={value} />
        )}
      </ScrollBox>
    </div>
  );
}
