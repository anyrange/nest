"use client";

import {
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleIcon,
  CircleXIcon,
  ListTodoIcon,
} from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { cn } from "@/lib/utils";

export interface PlanStep {
  readonly text: string;
  readonly status: "pending" | "in_progress" | "completed" | "failed";
}

const StepIcon = ({ status, live }: { readonly status: PlanStep["status"]; live: boolean }) => {
  const shared = "mt-[3px] size-3.5 shrink-0";
  switch (status) {
    case "completed":
      return <CircleCheckIcon aria-label="Done" className={cn(shared, "text-success")} />;
    case "failed":
      return <CircleXIcon aria-label="Failed" className={cn(shared, "text-destructive")} />;
    case "in_progress":
      return live ? (
        <CircleDashedIcon
          aria-label="Doing now"
          className={cn(
            shared,
            "animate-spin text-live [animation-duration:4s] motion-reduce:animate-none",
          )}
        />
      ) : (
        <CircleDotIcon aria-label="Doing now" className={cn(shared, "text-foreground")} />
      );
    case "pending":
      return <CircleIcon aria-label="To do" className={cn(shared, "text-muted-foreground/60")} />;
  }
};

/** An agent's list of what it means to do. Folded, it is how far it got and the step it is on. */
export function Plan({
  steps,
  live = false,
  title = "Plan",
  defaultOpen = true,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title"> & {
  steps: ReadonlyArray<PlanStep>;
  /** Whether the run goes on: the step it is on turns. */
  live?: boolean | undefined;
  title?: ReactNode;
  defaultOpen?: boolean | undefined;
}) {
  const done = steps.filter((step) => step.status === "completed").length;
  const current = steps.find((step) => step.status === "in_progress");
  return (
    <Fold
      data-slot="plan"
      defaultOpen={defaultOpen}
      className={cn("min-w-0 rounded-xl bg-card text-sm", className)}
      {...props}
    >
      <FoldTrigger className="w-full items-baseline gap-2.5 rounded-xl px-3.5 py-2.5 leading-5">
        <ListTodoIcon aria-hidden className="size-3.5 shrink-0 self-center text-muted-foreground" />
        <span className="shrink-0 font-medium">{title}</span>
        <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground transition-opacity group-aria-expanded/fold:opacity-0">
          {current?.text}
        </span>
        <span aria-hidden className="flex w-16 shrink-0 gap-0.5 self-center">
          {steps.map((step, index) => (
            <span
              key={index}
              className={cn(
                "h-1 min-w-px flex-1 rounded-full bg-foreground/12 transition-colors duration-500",
                step.status === "completed" && "bg-success",
                step.status === "failed" && "bg-destructive",
                step.status === "in_progress" && (live ? "bg-live" : "bg-foreground/50"),
              )}
            />
          ))}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {done} of {steps.length}
        </span>
        <FoldChevron />
      </FoldTrigger>
      <FoldContent className="px-3.5 pb-3">
        <ol className="flex flex-col gap-1.5">
          {steps.map((step, index) => (
            <li key={index} className="flex min-w-0 gap-2.5 leading-5">
              <StepIcon status={step.status} live={live} />
              <span
                className={cn(
                  "min-w-0 break-words transition-colors duration-500",
                  step.status === "completed" && "text-muted-foreground",
                  step.status === "pending" && "text-foreground/75",
                  step.status === "in_progress" && "font-medium",
                )}
              >
                {step.text}
              </span>
            </li>
          ))}
        </ol>
      </FoldContent>
    </Fold>
  );
}

/** A plan an agent wrote in plan mode, waiting for a word to go on. */
export function ProposedPlan({
  title = "Proposed plan",
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  title?: ReactNode;
  /** What answers it: go ahead, or say what to change. */
  actions?: ReactNode;
  /** The plan itself, usually as Markdown. */
  children: ReactNode;
}) {
  return (
    <section
      data-slot="proposed-plan"
      className={cn("min-w-0 rounded-2xl border border-border bg-background", className)}
      {...props}
    >
      <header className="flex items-center gap-2.5 px-4 pt-3.5 text-sm font-medium">
        <ListTodoIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        {title}
      </header>
      <div className="px-4 py-3">{children}</div>
      {actions === undefined ? null : (
        <footer className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
          {actions}
        </footer>
      )}
    </section>
  );
}
