// A face for an agent that has none: a small symmetrical figure made from its name, the same
// one each time, so ten agents of one provider can be told apart.
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** FNV-1a: a few steps, and one letter changes everything. */
const hash = (text: string): number => {
  let value = 2_166_136_261;
  for (const character of text) {
    value = Math.imul(value ^ (character.codePointAt(0) ?? 0), 16_777_619);
  }
  value = Math.imul(value ^ (value >>> 15), 2_246_822_507);
  return (value ^ (value >>> 13)) >>> 0;
};

export function AgentAvatar({
  name,
  className,
  ...props
}: Omit<ComponentProps<"svg">, "children" | "name"> & {
  /** What it is made from: a name, or an id if names change. */
  name: string;
}) {
  const seed = hash(name);
  const hue = seed % 360;
  // Three columns of five are drawn, and the first two again on the other side.
  const cells = Array.from({ length: 15 }, (_, index) => ({
    x: index % 3,
    y: Math.floor(index / 3),
    on: ((seed >>> (index + 9)) & 1) === 1,
  })).filter((cell) => cell.on || (cell.x === 2 && cell.y === 2));
  return (
    <svg
      role="img"
      aria-label={name}
      viewBox="0 0 28 28"
      data-slot="agent-avatar"
      className={cn("size-7 shrink-0 rounded-[28%]", className)}
      {...props}
    >
      <rect width="28" height="28" fill={`oklch(0.36 0.09 ${hue})`} />
      <g fill={`oklch(0.86 0.12 ${(hue + 40) % 360})`}>
        {cells.flatMap(({ x, y }) =>
          (x === 2 ? [2] : [x, 4 - x]).map((column) => (
            <rect
              key={`${column}-${y}`}
              x={4 + column * 4}
              y={4 + y * 4}
              width="4.05"
              height="4.05"
            />
          )),
        )}
      </g>
    </svg>
  );
}
