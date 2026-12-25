import {
  BotIcon,
  BrainIcon,
  ChevronsRightIcon,
  CircleIcon,
  HourglassIcon,
  WrenchIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { seriesColor } from "@/lib/series";
import type { SpanKind } from "@/lib/telemetry";
import { cn } from "@/lib/utils";

const KINDS: Readonly<
  Record<
    SpanKind,
    {
      readonly label: string;
      readonly Icon: LucideIcon;
      readonly color: string;
      /** What fills its bar, where that is not the color alone. */
      readonly fill?: string;
    }
  >
> = {
  run: { label: "Run", Icon: BotIcon, color: "var(--muted-foreground)" },
  model: { label: "Model", Icon: BrainIcon, color: seriesColor(0) },
  tool: { label: "Tool", Icon: WrenchIcon, color: seriesColor(1) },
  step: { label: "Step", Icon: ChevronsRightIcon, color: seriesColor(2) },
  wait: {
    label: "Wait",
    Icon: HourglassIcon,
    color: "var(--warning)",
    fill: "repeating-linear-gradient(135deg, var(--warning) 0 1.5px, color-mix(in oklab, var(--warning) 18%, transparent) 1.5px 5px)",
  },
  other: {
    label: "Other",
    Icon: CircleIcon,
    color: "color-mix(in oklab, var(--muted-foreground) 60%, transparent)",
  },
};

/** What a kind of span is called. */
export const spanKindLabel = (kind: SpanKind): string => KINDS[kind].label;

/** The color a kind of span is told by. */
export const spanKindColor = (kind: SpanKind): string => KINDS[kind].color;

/** The background of its bar: a wait is hatched. */
export const spanKindFill = (kind: SpanKind): string => KINDS[kind].fill ?? KINDS[kind].color;

/** What a span is of: a run, a model, a tool, a wait, a step. */
export function SpanIcon({
  kind,
  className,
  style,
  ...props
}: Omit<ComponentProps<"svg">, "ref"> & { kind: SpanKind }) {
  const { Icon, label, color } = KINDS[kind];
  return (
    <Icon
      role="img"
      aria-label={label}
      data-slot="span-icon"
      className={cn("size-3.5 shrink-0", className)}
      style={{ color, ...style }}
      {...props}
    />
  );
}
