"use client";

import { PlugIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { WorkingDots } from "@/components/nestcn/working";
import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

export interface McpTool {
  readonly name: string;
  readonly description?: string | undefined;
  /** Off for this agent. */
  readonly disabled?: boolean | undefined;
}

const STATE = {
  connected: "",
  connecting: "Connecting",
  unauthorized: "Sign-in needed",
  failed: "Could not connect",
  disabled: "Off",
} as const;

export type McpServerState = keyof typeof STATE;

/** A server of tools: whether it is there, and what it gives the agent. */
export function McpServer({
  name,
  state = "connected",
  transport,
  tools = [],
  error,
  icon,
  actions,
  onToolChange,
  defaultOpen,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  name: string;
  state?: McpServerState | undefined;
  /** Where it is: a command or an address. */
  transport?: string | undefined;
  tools?: ReadonlyArray<McpTool> | undefined;
  error?: string | undefined;
  icon?: ReactNode;
  /** What can be done about it: sign in, retry. */
  actions?: ReactNode;
  /** Gives each tool a switch. */
  onToolChange?: ((tool: McpTool, on: boolean) => void) | undefined;
  defaultOpen?: boolean | undefined;
}) {
  const on = tools.filter((tool) => tool.disabled !== true).length;
  const count =
    on === tools.length ? plural(on, "tool") : `${on} of ${plural(tools.length, "tool")}`;
  return (
    <Fold
      defaultOpen={defaultOpen}
      data-slot="mcp-server"
      className={cn("min-w-0 text-[13px]", className)}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-2">
        <FoldTrigger
          disabled={tools.length === 0}
          className="flex-1 items-baseline gap-2.5 py-2.5 leading-5"
        >
          <span
            className={cn(
              "grid size-4 shrink-0 place-items-center self-center text-muted-foreground [&_svg]:size-4",
              state === "disabled" && "opacity-50",
            )}
          >
            {state === "connecting" ? <WorkingDots /> : (icon ?? <PlugIcon aria-hidden />)}
          </span>
          <span
            className={cn("shrink-0 font-medium", state === "disabled" && "text-muted-foreground")}
          >
            {name}
          </span>
          {transport === undefined ? null : (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {transport}
            </span>
          )}
          <span
            className={cn(
              "ml-auto shrink-0 text-xs text-muted-foreground",
              state === "failed" && "text-destructive",
              state === "unauthorized" && "text-warning-foreground",
            )}
          >
            {state === "connected" ? count : STATE[state]}
          </span>
          <FoldChevron />
        </FoldTrigger>
        {actions}
      </div>
      {error === undefined ? null : <p className="pb-2 pl-6.5 text-xs text-destructive">{error}</p>}
      <FoldContent className="pb-2 pl-6.5">
        <ul className="flex flex-col">
          {tools.map((tool) => {
            const content = (
              <>
                <span className="flex min-w-0 flex-1 flex-col">
                  <code
                    className={cn(
                      "truncate font-mono text-xs leading-5",
                      tool.disabled === true && "text-muted-foreground line-through",
                    )}
                  >
                    {tool.name}
                  </code>
                  {tool.description === undefined ? null : (
                    <span className="line-clamp-2 text-xs text-muted-foreground">
                      {tool.description}
                    </span>
                  )}
                </span>
                {onToolChange === undefined ? null : (
                  <input
                    type="checkbox"
                    role="switch"
                    checked={tool.disabled !== true}
                    onChange={(event) => onToolChange(tool, event.currentTarget.checked)}
                    className="relative mt-0.5 h-4 w-7 shrink-0 cursor-pointer appearance-none rounded-full bg-foreground/20 transition-colors outline-none before:absolute before:top-0.5 before:left-0.5 before:size-3 before:rounded-full before:bg-background before:transition-transform checked:bg-foreground checked:before:translate-x-3 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:before:transition-none"
                  />
                )}
              </>
            );
            const row = "flex min-w-0 items-start gap-3 py-1.5";
            return (
              <li key={tool.name}>
                {onToolChange === undefined ? (
                  <div className={row}>{content}</div>
                ) : (
                  <label className={cn(row, "cursor-pointer")}>{content}</label>
                )}
              </li>
            );
          })}
        </ul>
      </FoldContent>
    </Fold>
  );
}
