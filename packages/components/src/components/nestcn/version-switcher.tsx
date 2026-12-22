import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** Which of several answers to one message this is: "2 of 3", with the others a step away. */
export function VersionSwitcher({
  version,
  count,
  onVersionChange,
  label = "Answer",
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** From 1. */
  version: number;
  count: number;
  onVersionChange: (version: number) => void;
  /** What there are several of. */
  label?: string | undefined;
}) {
  const button =
    "grid size-6 place-items-center rounded-md outline-none hover:bg-foreground/8 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 disabled:pointer-events-none disabled:opacity-35";
  return (
    <div
      role="group"
      aria-label={`${label} ${version} of ${count}`}
      data-slot="version-switcher"
      className={cn(
        "inline-flex items-center text-xs text-muted-foreground tabular-nums",
        className,
      )}
      {...props}
    >
      <button
        type="button"
        aria-label={`Previous ${label.toLowerCase()}`}
        disabled={version <= 1}
        onClick={() => onVersionChange(version - 1)}
        className={button}
      >
        <ChevronLeftIcon aria-hidden className="size-3.5" />
      </button>
      <span aria-live="polite" className="px-0.5">
        {version} of {count}
      </span>
      <button
        type="button"
        aria-label={`Next ${label.toLowerCase()}`}
        disabled={version >= count}
        onClick={() => onVersionChange(version + 1)}
        className={button}
      >
        <ChevronRightIcon aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}
