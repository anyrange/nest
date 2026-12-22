// The lines of a change and its size, with no highlighter: `diff` has the same in color.
import type { ComponentProps, ReactNode } from "react";

import type { DiffLine } from "@/lib/patch";
import { cn } from "@/lib/utils";

/** `+12 −3`. */
export function DiffStat({
  additions,
  deletions,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & { additions: number; deletions: number }) {
  return (
    <span
      data-slot="diff-stat"
      aria-label={`${additions} added, ${deletions} removed`}
      className={cn("inline-flex shrink-0 gap-1.5 text-xs tabular-nums", className)}
      {...props}
    >
      {additions === 0 && deletions > 0 ? null : (
        <span className="text-success-foreground">+{additions}</span>
      )}
      {deletions === 0 ? null : <span className="text-destructive">−{deletions}</span>}
    </span>
  );
}

const LINE: Readonly<Record<DiffLine["kind"], string>> = {
  add: "bg-success/12",
  remove: "bg-destructive/10",
  context: "",
};

const SIGN: Readonly<Record<DiffLine["kind"], string>> = { add: "+", remove: "−", context: "" };

const plain = (text: string) => <code className="pr-4 whitespace-pre">{text}</code>;

/** A hunk's lines, numbered as the file now is (as it was, for one removed). */
export function PlainDiffLines({
  lines,
  marked = [],
  code = plain,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  lines: ReadonlyArray<DiffLine>;
  /** Lines to point at, by the numbers shown beside them. */
  marked?: ReadonlyArray<number> | undefined;
  /** How a line's text is drawn, such as in color. */
  code?: ((text: string) => ReactNode) | undefined;
}) {
  return (
    <div
      data-slot="diff-lines"
      className={cn("overflow-x-auto font-mono text-xs leading-5", className)}
      {...props}
    >
      {/* As wide as its longest line, so a fill reaches the end of what is scrolled to. */}
      <div className="w-max min-w-full">
        {lines.map((line, index) => (
          <div
            key={index}
            data-kind={line.kind}
            className={cn(
              "flex",
              LINE[line.kind],
              // One removed has the number it had, which may be another line's now.
              line.kind !== "remove" &&
                line.new !== undefined &&
                marked.includes(line.new) &&
                "bg-warning/15 shadow-[inset_2px_0_var(--warning)]",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "sticky left-0 w-11 shrink-0 pr-2.5 text-right text-muted-foreground/70 tabular-nums select-none",
                line.kind === "add" && "text-success-foreground",
                line.kind === "remove" && "text-destructive",
              )}
            >
              {line.kind === "remove" ? line.old : line.new}
            </span>
            <span aria-hidden className="w-4 shrink-0 text-muted-foreground select-none">
              {SIGN[line.kind]}
            </span>
            {code(line.text)}
          </div>
        ))}
      </div>
    </div>
  );
}
