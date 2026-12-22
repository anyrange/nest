"use client";

// What an agent may do without asking. Each level says what it means, and one the agent's
// harness cannot hold it to is off, with the reason.
import { CheckIcon, HandIcon, LockIcon, LockOpenIcon, ShieldCheckIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export type Access = "read" | "ask" | "workspace" | "full";

const LEVELS: ReadonlyArray<{
  readonly id: Access;
  readonly label: string;
  readonly detail: string;
  readonly icon: LucideIcon;
}> = [
  {
    id: "read",
    label: "Read only",
    detail: "Reads and searches. Changes nothing.",
    icon: LockIcon,
  },
  { id: "ask", label: "Ask first", detail: "Asks before each edit and command.", icon: HandIcon },
  {
    id: "workspace",
    label: "Edit workspace",
    detail: "Edits and runs commands in its own folder.",
    icon: ShieldCheckIcon,
  },
  {
    id: "full",
    label: "Full access",
    detail: "Everything you can do on this machine, network included.",
    icon: LockOpenIcon,
  },
];

const NOTHING: Partial<Record<Access, string>> = {};

export function AccessPicker({
  value,
  onValueChange,
  unavailable = NOTHING,
  className,
  ...props
}: Omit<ComponentProps<"button">, "value" | "children"> & {
  value: Access;
  onValueChange: (access: Access) => void;
  /** The levels that cannot be held, each with why. */
  unavailable?: Partial<Record<Access, string>> | undefined;
}) {
  const [open, setOpen] = useState(false);
  const current = LEVELS.find((level) => level.id === value);
  const Icon = current?.icon ?? LockIcon;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Access: ${current?.label ?? value}`}
        className={cn(
          "inline-flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 aria-expanded:bg-foreground/5",
          // The one level that needs a second look.
          value === "full" && "text-warning-foreground hover:text-warning-foreground",
          className,
        )}
        {...props}
      >
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{current?.label}</span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-0.5 p-1.5">
        {LEVELS.map(({ id, label, detail, icon: LevelIcon }) => {
          const why = unavailable[id];
          return (
            <button
              key={id}
              type="button"
              aria-pressed={id === value}
              disabled={why !== undefined}
              onClick={() => {
                setOpen(false);
                onValueChange(id);
              }}
              className="flex min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/70 disabled:opacity-50 disabled:hover:bg-transparent"
            >
              <LevelIcon aria-hidden className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block leading-5">{label}</span>
                <span className="block text-xs leading-snug text-muted-foreground">
                  {why ?? detail}
                </span>
              </span>
              {id === value ? (
                <CheckIcon aria-hidden className="mt-[3px] size-3.5 shrink-0" />
              ) : null}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
