"use client";

// An agent asks before it acts. What it wants to do is the largest thing on the card, since
// that is what is being agreed to; the answers are one key each.
import { useHotkey } from "@tanstack/react-hotkeys";
import { CheckIcon, ShieldQuestionIcon, XIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type ApprovalDecision = "allow_once" | "allow_always" | "reject";

export function Approval({
  title,
  reason,
  children,
  allowAlways,
  onDecide,
  shortcuts = false,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  /** What it asks, as a question or a plain statement: "Run a command". */
  title: ReactNode;
  /** Why it asks, in the agent's words. */
  reason?: ReactNode;
  /** What it would do: a command in a `Terminal`, an edit in an `EditDiff`. */
  children?: ReactNode;
  /** What "always" would allow, such as "pnpm test in this project". Without it, it is not offered. */
  allowAlways?: string | undefined;
  /** Takes the answer. While its promise is pending the card waits; if it fails, it asks again. */
  onDecide: (decision: ApprovalDecision) => void | Promise<void>;
  /** Answers with ⌘↵ and ⌘⌫ (Ctrl elsewhere) from anywhere on the page. Give it to one card at a time. */
  shortcuts?: boolean | undefined;
}) {
  const [pending, setPending] = useState<ApprovalDecision>();
  const [failed, setFailed] = useState(false);
  const decide = async (decision: ApprovalDecision) => {
    if (pending !== undefined) {
      return;
    }
    setPending(decision);
    setFailed(false);
    try {
      await onDecide(decision);
    } catch {
      setFailed(true);
    } finally {
      setPending(undefined);
    }
  };
  const decideByKey = (event: KeyboardEvent, decision: ApprovalDecision) => {
    // A field with something in it keeps its own ⌘↵ and ⌘⌫.
    const field = document.activeElement;
    if (event.repeat || (field !== null && "value" in field && field.value !== "")) {
      return;
    }
    event.preventDefault();
    void decide(decision);
  };
  const whenAsked = {
    enabled: shortcuts,
    preventDefault: false,
    stopPropagation: false,
    // Cards without shortcuts register too, disabled: that is no conflict.
    conflictBehavior: "allow",
  } as const;
  useHotkey("Mod+Enter", (event) => decideByKey(event, "allow_once"), whenAsked);
  useHotkey("Mod+Backspace", (event) => decideByKey(event, "reject"), whenAsked);
  return (
    <section
      aria-label="Approval needed"
      data-slot="approval"
      className={cn(
        "min-w-0 rounded-2xl border border-warning/40 bg-background text-sm",
        className,
      )}
      {...props}
    >
      <div className="flex min-w-0 gap-2.5 px-4 pt-3.5">
        <ShieldQuestionIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning-foreground"
        />
        <div className="min-w-0 flex-1">
          <h3 className="leading-5 font-medium break-words">{title}</h3>
          {reason === undefined ? null : (
            <p className="mt-0.5 leading-relaxed text-pretty text-muted-foreground">{reason}</p>
          )}
        </div>
      </div>
      {children === undefined || children === null ? null : (
        <div className="px-4 pt-3">{children}</div>
      )}
      <div className="flex flex-wrap items-center gap-2 px-4 py-3.5">
        <Button
          size="sm"
          disabled={pending !== undefined}
          onClick={() => void decide("allow_once")}
        >
          Allow
          {shortcuts ? <Keys>↵</Keys> : null}
        </Button>
        {allowAlways === undefined ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={pending !== undefined}
            onClick={() => void decide("allow_always")}
            className="max-w-full"
          >
            <span className="truncate">Always allow {allowAlways}</span>
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={pending !== undefined}
          onClick={() => void decide("reject")}
          className="ml-auto"
        >
          Reject
          {shortcuts ? <Keys>⌫</Keys> : null}
        </Button>
        {failed ? (
          <p role="alert" className="basis-full text-xs text-destructive">
            The answer did not reach the agent. Try again.
          </p>
        ) : null}
      </div>
    </section>
  );
}

const isMac = () =>
  typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.userAgent);

const Keys = ({ children }: { readonly children: string }) => (
  <kbd suppressHydrationWarning className="font-sans text-xs opacity-60">
    {isMac() ? "⌘" : "Ctrl "}
    {children}
  </kbd>
);

const OUTCOMES = {
  allow_once: "Allowed",
  allow_always: "Always allowed",
  reject: "Rejected",
  cancelled: "Not answered",
} as const;

/** What became of one: a line where the card was. */
export function ApprovalOutcome({
  outcome,
  title,
  by,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children" | "title"> & {
  outcome: ApprovalDecision | "cancelled";
  title: ReactNode;
  /** Who answered, where it was not the reader: a policy, another person. */
  by?: ReactNode;
}) {
  const allowed = outcome === "allow_once" || outcome === "allow_always";
  const Icon = allowed ? CheckIcon : XIcon;
  return (
    <div
      data-slot="approval-outcome"
      className={cn("flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground", className)}
      {...props}
    >
      <Icon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          allowed ? "text-success" : outcome === "reject" ? "text-destructive" : "",
        )}
      />
      <span className="shrink-0">
        {OUTCOMES[outcome]}
        {by === undefined ? null : <> by {by}</>}
      </span>
      <span className="min-w-0 truncate text-foreground/80">{title}</span>
    </div>
  );
}
