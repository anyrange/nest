"use client";

// A command and what it printed. The end is what matters, so a long output shows its last lines
// and says how many came before.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { ScrollBox } from "@/components/nestcn/scroll-box";
import { WorkingDots } from "@/components/nestcn/working";
import { formatDuration, plural } from "@/lib/agent-format";
import { parseAnsi } from "@/lib/ansi";
import type { AnsiColor } from "@/lib/ansi";
import { cn } from "@/lib/utils";

const COLORS: Readonly<Record<AnsiColor, string>> = {
  black: "text-muted-foreground",
  red: "text-destructive",
  green: "text-success-foreground",
  yellow: "text-warning-foreground",
  blue: "text-blue-600 dark:text-blue-400",
  magenta: "text-purple-600 dark:text-purple-400",
  cyan: "text-cyan-700 dark:text-cyan-400",
  white: "text-foreground",
  gray: "opacity-60",
};

export function Terminal({
  command,
  output = "",
  cwd,
  running = false,
  exitCode,
  durationMs,
  tail = 16,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  command?: string | undefined;
  /** What it printed, with its ANSI colors. */
  output?: string | undefined;
  /** Where it ran, shown before the command. */
  cwd?: string | undefined;
  running?: boolean | undefined;
  /** Shown when it is not zero. */
  exitCode?: number | undefined;
  durationMs?: number | undefined;
  /** How many of its last lines show before "Show earlier lines". */
  tail?: number | undefined;
}) {
  const [all, setAll] = useState(false);
  const lines = useMemo(() => parseAnsi(output.replace(/\n+$/, "")), [output]);
  const hidden = all || lines.length <= tail + 3 ? 0 : lines.length - tail;
  const failed = exitCode !== undefined && exitCode !== 0;
  const box = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const ran = useRef(running);
  useLayoutEffect(() => {
    const element = box.current;
    // Once more when it ends: its last lines may come with the end.
    if ((running || ran.current) && follows.current && element !== null) {
      element.scrollTop = element.scrollHeight;
    }
    ran.current = running;
  }, [lines, running]);
  return (
    <div
      data-slot="terminal"
      className={cn(
        "group/terminal relative min-w-0 overflow-hidden rounded-xl bg-muted font-mono text-xs leading-5",
        className,
      )}
      {...props}
    >
      {command === undefined ? null : (
        <div className="flex min-w-0 items-start gap-2 py-2 pr-10 pl-3.5">
          <span aria-hidden className="text-muted-foreground select-none">
            {cwd === undefined ? "$" : `${cwd} $`}
          </span>
          <code className="min-w-0 flex-1 break-words whitespace-pre-wrap">{command}</code>
        </div>
      )}
      <CopyButton
        text={() =>
          command === undefined
            ? lines.map((line) => line.map((span) => span.text).join("")).join("\n")
            : command
        }
        label={command === undefined ? "Copy output" : "Copy command"}
        className="absolute top-1.5 right-1.5 bg-muted opacity-0 group-hover/terminal:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      />
      {hidden === 0 ? null : (
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setAll(true)}
          className={cn(
            "block w-full px-3.5 pb-1 text-left text-muted-foreground outline-none hover:text-foreground focus-visible:underline",
            command === undefined && "pt-2.5",
          )}
        >
          Show {plural(hidden, "earlier line")}
        </button>
      )}
      {output === "" ? null : (
        <ScrollBox
          ref={box}
          onScroll={(event) => {
            const element = event.currentTarget;
            follows.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
          }}
          className={cn(
            "max-h-96 px-3.5 pb-2.5 text-foreground/85",
            command === undefined && hidden === 0 && "pt-2.5",
          )}
        >
          <pre>
            {lines.slice(hidden).map((line, index) => (
              <div key={hidden + index} className="min-h-5">
                {line.map((span, at) => (
                  <span
                    key={at}
                    className={cn(
                      span.color !== undefined && COLORS[span.color],
                      span.bold === true && "font-semibold",
                      span.dim === true && "opacity-60",
                      span.underline === true && "underline",
                    )}
                  >
                    {span.text}
                  </span>
                ))}
              </div>
            ))}
          </pre>
        </ScrollBox>
      )}
      {running || failed || durationMs !== undefined ? (
        <div className="flex items-center gap-2 border-t border-border/60 px-3.5 py-1.5 font-sans text-xs text-muted-foreground tabular-nums">
          {running ? (
            <>
              <WorkingDots />
              Running
            </>
          ) : failed ? (
            <span className="text-destructive">Exited with {exitCode}</span>
          ) : (
            "Finished"
          )}
          {durationMs === undefined ? null : (
            <span className="ml-auto">{formatDuration(durationMs)}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}
