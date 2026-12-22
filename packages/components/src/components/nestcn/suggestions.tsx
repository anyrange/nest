import { CornerDownLeftIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/utils";

export interface PromptSuggestion {
  readonly id: string;
  readonly title: string;
  /** The message it writes; its title without one. */
  readonly prompt?: string | undefined;
  /** Why it is offered, or what it would do. */
  readonly detail?: string | undefined;
  readonly icon?: ReactNode;
}

/** What could be asked: as rows on an empty thread, or as chips after an answer. */
export function Suggestions({
  suggestions,
  onSelect,
  variant = "rows",
  className,
  ...props
}: Omit<ComponentProps<"ul">, "children" | "onSelect"> & {
  suggestions: ReadonlyArray<PromptSuggestion>;
  /** Given the message to send, or to put in the composer. */
  onSelect: (prompt: string, suggestion: PromptSuggestion) => void;
  variant?: "rows" | "chips" | undefined;
}) {
  const chips = variant === "chips";
  return (
    <ul
      data-slot="suggestions"
      className={cn(
        "flex min-w-0",
        chips ? "flex-wrap gap-1.5" : "flex-col divide-y divide-border/70",
        className,
      )}
      {...props}
    >
      {suggestions.map((suggestion) => (
        <li key={suggestion.id} className="min-w-0">
          <button
            type="button"
            onClick={() => onSelect(suggestion.prompt ?? suggestion.title, suggestion)}
            className={cn(
              "group/suggestion flex min-w-0 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/70 [&_svg]:size-4 [&_svg]:shrink-0",
              chips
                ? "h-8 max-w-full items-center gap-1.5 rounded-full border border-border px-3 text-[13px] hover:bg-accent [&_svg]:size-3.5 [&_svg]:text-muted-foreground"
                : "w-full items-start gap-3 rounded-lg px-2 py-3 text-sm hover:bg-accent/60",
            )}
          >
            {suggestion.icon === undefined ? null : (
              <span className={cn("shrink-0 text-muted-foreground", !chips && "pt-0.5")}>
                {suggestion.icon}
              </span>
            )}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={cn(chips && "truncate")}>{suggestion.title}</span>
              {chips || suggestion.detail === undefined ? null : (
                <span className="text-[13px] text-muted-foreground">{suggestion.detail}</span>
              )}
            </span>
            {chips ? null : (
              <CornerDownLeftIcon
                aria-hidden
                className="mt-0.5 text-muted-foreground opacity-0 group-hover/suggestion:opacity-100 group-focus-visible/suggestion:opacity-100"
              />
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
