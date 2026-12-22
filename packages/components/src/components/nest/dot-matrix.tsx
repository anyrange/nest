"use client";

// A small screen of dots, with a motion for each thing an agent does, so the kind of work can be
// told without reading. It draws with CSS alone: a row of these costs no script.
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

const SIZE = 5;
const CELLS = Array.from({ length: SIZE * SIZE }, (_, index) => ({
  x: index % SIZE,
  y: Math.floor(index / SIZE),
}));

interface Motion {
  /** How long a round is, in ms. */
  readonly round: number;
  /** When in the round a dot lights, from 0 to 1; undefined for one that stays dim. */
  readonly at: (x: number, y: number) => number | undefined;
}

const MIDDLE = 2;

const MOTIONS = {
  /** Rings leave the middle. */
  thinking: { round: 1600, at: (x, y) => Math.hypot(x - MIDDLE, y - MIDDLE) / 3.4 },
  /** A line sweeps across. */
  searching: { round: 1200, at: (x) => x / SIZE },
  /** Row after row, as text is read. */
  reading: { round: 2200, at: (x, y) => (y * SIZE + x) / (SIZE * SIZE) },
  /** Lines of different lengths are typed. */
  writing: {
    round: 2000,
    at: (x, y) => (x > ([4, 2, 3, 1, 4][y] ?? 0) ? undefined : (y * SIZE + x) / (SIZE * SIZE)),
  },
  /** A prompt and its cursor. */
  running: {
    round: 1100,
    at: (x, y) =>
      (x === 0 && (y === 1 || y === 3)) || (x === 1 && y === 2)
        ? 0
        : y === 4 && x > 1
          ? 0.5
          : undefined,
  },
  /** One goes around the edge. */
  waiting: {
    round: 1800,
    at: (x, y) => {
      const edge = x === 0 || y === 0 || x === 4 || y === 4;
      return edge ? (Math.atan2(y - MIDDLE, x - MIDDLE) / Math.PI + 1) / 2 : undefined;
    },
  },
} satisfies Record<string, Motion>;

export type DotMatrixMotion = keyof typeof MOTIONS;

export function DotMatrix({
  motion = "thinking",
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & { motion?: DotMatrixMotion | undefined }) {
  const { round, at }: Motion = MOTIONS[motion];
  return (
    <span
      aria-hidden
      data-slot="dot-matrix"
      className={cn("inline-grid size-5 shrink-0 grid-cols-5 gap-[8%] text-live", className)}
      {...props}
    >
      {CELLS.map(({ x, y }) => {
        const when = at(x, y);
        return (
          <span
            // The motion is part of the key, so all its dots start together when it changes.
            key={`${motion}-${x}-${y}`}
            className={cn(
              "aspect-square rounded-full bg-current opacity-20",
              when !== undefined &&
                "animate-[agent-pulse_var(--round)_ease-in-out_infinite] motion-reduce:animate-none motion-reduce:opacity-70",
            )}
            style={
              when === undefined
                ? undefined
                : {
                    ["--round" as string]: `${round}ms`,
                    animationDelay: `${when * round - round}ms`,
                  }
            }
          />
        );
      })}
    </span>
  );
}
