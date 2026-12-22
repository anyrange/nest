"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export function CopyButton({
  text,
  label = "Copy",
  className,
  ...props
}: Omit<ComponentProps<"button">, "children"> & {
  /** What it copies, or how to get it: read when it is clicked. */
  text: string | (() => string);
  label?: string | undefined;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof text === "string" ? text : text());
      setCopied(true);
    } catch {
      // Refused by the browser: the button stays as it was, which says nothing was copied.
    }
  };
  const Icon = copied ? CheckIcon : CopyIcon;
  return (
    <button
      type="button"
      data-slot="copy-button"
      aria-label={copied ? "Copied" : label}
      title={label}
      onClick={() => void copy()}
      className={cn(
        "grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70",
        className,
      )}
      {...props}
    >
      <Icon aria-hidden className={cn("size-3.5", copied && "text-success-foreground")} />
    </button>
  );
}
