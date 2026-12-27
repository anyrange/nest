// A whole as one bar of its parts, each named with its amount under it: tokens by type.
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export interface UsagePart {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  /** A CSS color. Default: a gray of its own. */
  readonly color?: string | undefined;
}

// Neighbors are far apart, as the parts are told by their place as much as by their shade.
const SHADES = [55, 22, 70, 38, 92];

const shadeOf = (index: number) =>
  `color-mix(in oklab, var(--foreground) ${SHADES[index % SHADES.length] ?? 50}%, var(--background))`;

export function UsageSplit({
  parts,
  format,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  /** In the order they are shown. One of nothing is left out. */
  parts: ReadonlyArray<UsagePart>;
  format: (value: number) => string;
}) {
  const shown = parts.flatMap((part, index) =>
    part.value > 0 ? [{ ...part, color: part.color ?? shadeOf(index) }] : [],
  );
  return (
    <div
      data-slot="usage-split"
      className={cn("flex min-w-0 flex-col gap-3 text-[13px]", className)}
      {...props}
    >
      <div aria-hidden className="flex h-2.5 gap-0.5 overflow-hidden rounded-sm bg-foreground/6">
        {shown.map(({ id, value, color }) => (
          <span
            key={id}
            className="min-w-0.5 basis-0"
            style={{ flexGrow: value, background: color }}
          />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-6 gap-y-1.5">
        {shown.map(({ id, label, value, color }) => (
          <li key={id} className="flex items-center gap-2">
            <span aria-hidden className="size-2 rounded-[2px]" style={{ background: color }} />
            <span className="text-muted-foreground">{label}</span>
            <span className="tabular-nums">{format(value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
