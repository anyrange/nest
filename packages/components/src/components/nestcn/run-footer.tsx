// The small print under a reply: what answered, how long it took, what it used.
import type { ComponentProps, ReactNode } from "react";

import { ProviderIcon, ModelName } from "@/components/nestcn/provider-icon";
import { formatCost, formatDuration, formatTokens } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export function RunFooter({
  model,
  effort,
  durationMs,
  tokens,
  cost,
  children,
  className,
  ...props
}: ComponentProps<"div"> & {
  model?: { readonly id: string; readonly name: string } | undefined;
  effort?: string | undefined;
  durationMs?: number | undefined;
  tokens?: number | undefined;
  /** In dollars. */
  cost?: number | undefined;
  /** Its actions: copy, fork, roll back. */
  children?: ReactNode;
}) {
  return (
    <div
      data-slot="run-footer"
      className={cn(
        "flex min-h-6 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums",
        className,
      )}
      {...props}
    >
      {model === undefined ? null : (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <ProviderIcon of={model.id} className="size-3.5" />
          <span className="truncate">
            <ModelName>{model.name}</ModelName>
          </span>
          {effort === undefined ? null : <span className="opacity-75">{effort}</span>}
        </span>
      )}
      {durationMs === undefined ? null : <span>{formatDuration(durationMs)}</span>}
      {tokens === undefined ? null : <span>{formatTokens(tokens)} tokens</span>}
      {cost === undefined ? null : <span>{formatCost(cost)}</span>}
      {children === undefined ? null : (
        <span className="ml-auto flex items-center gap-0.5">{children}</span>
      )}
    </div>
  );
}
