// What happened to a thread between its messages, on a hairline: another model took over, the
// context was compacted, the files were kept.
import { ArrowLeftRightIcon, ArrowRightIcon, FoldVerticalIcon, HistoryIcon } from "lucide-react";
import { Fragment } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export function TimelineDivider({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="timeline-divider"
      className={cn("flex min-w-0 items-center gap-2 text-xs text-muted-foreground", className)}
      {...props}
    >
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 [&>svg]:size-3.5 [&>svg]:shrink-0">
        {children}
      </span>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}

export interface DividerModel {
  /** The model's id, or its harness: whose icon it gets. */
  readonly id: string;
  readonly name: string;
  readonly effort?: string | undefined;
}

const Model = ({ model }: { readonly model: DividerModel }) => (
  <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/85">
    <ProviderIcon of={model.id} className="size-3.5" />
    <span className="truncate">
      <ModelName>{model.name}</ModelName>
    </span>
    {model.effort === undefined ? null : (
      <span className="shrink-0 text-muted-foreground">{model.effort}</span>
    )}
  </span>
);

const Arrow = () => <ArrowRightIcon aria-label="to" className="size-3 shrink-0" />;

/** The next turn runs on another model, or at another effort. */
export function ModelSwitch({
  from,
  to,
  handoff = false,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** Several when more than one was tried, or handed over. Without any, the thread starts with `to`. */
  from?: DividerModel | ReadonlyArray<DividerModel> | undefined;
  to: DividerModel;
  /** Whether the new model was told what came before, as one of another harness has to be. */
  handoff?: boolean | undefined;
}) {
  const before = from === undefined ? [] : "id" in from ? [from] : from;
  return (
    <TimelineDivider {...props}>
      {handoff ? <ArrowLeftRightIcon aria-hidden /> : null}
      {handoff ? "Context handoff" : before.length === 0 ? "Started with" : null}
      {before.map((model, index) => (
        <Fragment key={index}>
          <Model model={model} />
          {/* Those a handoff is from did their parts; else each was tried after the one before. */}
          {handoff && index < before.length - 1 ? <span className="-ml-1">,</span> : <Arrow />}
        </Fragment>
      ))}
      <Model model={to} />
    </TimelineDivider>
  );
}

/** The session's context was summed up to make room. */
export function ContextCompacted({
  before,
  after,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** The tokens it held before and after. */
  before?: number | undefined;
  after?: number | undefined;
}) {
  return (
    <TimelineDivider {...props}>
      <FoldVerticalIcon aria-hidden />
      Context compacted
      {before === undefined ? null : (
        <span className="inline-flex items-center gap-1.5 text-foreground/85 tabular-nums">
          {formatTokens(before)}
          {after === undefined ? null : (
            <>
              <Arrow />
              {formatTokens(after)}
            </>
          )}
        </span>
      )}
    </TimelineDivider>
  );
}

/** The files as they were kept at this point, and what can be done with them. */
export function Checkpoint({
  label = "Checkpoint",
  children,
  ...props
}: ComponentProps<"div"> & {
  label?: ReactNode;
  /** Its actions, such as a button that restores it. */
  children?: ReactNode;
}) {
  return (
    <TimelineDivider {...props}>
      <HistoryIcon aria-hidden />
      {label}
      {children}
    </TimelineDivider>
  );
}
