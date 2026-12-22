"use client";

import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { Highlight, languageOf } from "@/components/nestcn/highlight";
import { cn } from "@/lib/utils";

/** Code as an agent writes it into a reply: named, copied in a click, and folded when long. */
export function CodeBlock({
  code,
  name,
  lang = languageOf(name),
  maxLines = 24,
  children,
  className,
  ...props
}: ComponentProps<"figure"> & {
  code: string;
  /** Its file, or its language. */
  name?: string | undefined;
  /** Its language, where the name does not tell. */
  lang?: string | undefined;
  /** How many lines show before "Show all". */
  maxLines?: number | undefined;
  /** The code drawn some other way, in place of `Highlight`. */
  children?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const lines = code.replace(/\n$/, "").split("\n").length;
  // A few lines more than the limit are shown rather than hidden behind a button.
  const folds = lines > maxLines + 4;
  return (
    <figure
      data-slot="code-block"
      className={cn("group/code relative min-w-0 overflow-hidden rounded-xl bg-muted", className)}
      {...props}
    >
      {name === undefined || name === "" ? null : (
        <figcaption className="flex h-8 items-center pr-10 pl-3.5 text-xs text-muted-foreground">
          <span className="truncate">{name}</span>
        </figcaption>
      )}
      <CopyButton
        text={code}
        label="Copy code"
        className="absolute top-1 right-1 bg-muted opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      />
      <pre
        // A scrolled region has to be reachable by keyboard.
        tabIndex={0}
        className={cn(
          "overflow-x-auto px-3.5 pb-3 font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
          name === undefined || name === "" ? "pt-3 pr-10" : "pt-0.5",
          folds && !all && "overflow-y-hidden",
        )}
        style={folds && !all ? { maxHeight: `${maxLines * 1.25}rem` } : undefined}
      >
        {children ?? <Highlight code={code} lang={lang} />}
      </pre>
      {folds ? (
        <button
          type="button"
          onClick={() => setAll((was) => !was)}
          className={cn(
            "flex w-full items-center justify-center gap-1 pb-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:underline",
            all
              ? "pt-1"
              : "absolute inset-x-0 bottom-0 bg-linear-to-t from-muted from-40% to-transparent pt-8",
          )}
        >
          {all ? "Show less" : `Show all ${lines} lines`}
          <ChevronDownIcon aria-hidden className={cn("size-3", all && "rotate-180")} />
        </button>
      ) : null}
    </figure>
  );
}
