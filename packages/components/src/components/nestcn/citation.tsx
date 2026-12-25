"use client";

import { FileTextIcon, GlobeIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

export interface Source {
  readonly id: string;
  readonly title: string;
  /** Where it opens. Without one it is a file or a note of the agent's own. */
  readonly url?: string | undefined;
  /** What it says that bears on the claim. */
  readonly quote?: string | undefined;
  readonly icon?: ReactNode;
}

// A page an agent names can say anything: only links a browser may follow are links.
const safe = (url: string | undefined): string | undefined =>
  url !== undefined && /^https?:\/\//i.test(url) && URL.canParse(url) ? url : undefined;

const hostOf = (source: Source): string | undefined => {
  const url = safe(source.url);
  return url === undefined ? undefined : new URL(url).hostname.replace(/^www\./, "");
};

function SourceMark({ source }: { readonly source: Source }) {
  return (
    <span className="grid size-4 shrink-0 place-items-center text-muted-foreground [&_svg]:size-3.5">
      {source.icon ??
        (safe(source.url) === undefined ? <FileTextIcon aria-hidden /> : <GlobeIcon aria-hidden />)}
    </span>
  );
}

/** The number after a claim. It opens on what the claim rests on. */
export function Citation({
  number,
  source,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children"> & { number: number; source: Source }) {
  const url = safe(source.url);
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`Source ${number}: ${source.title}`}
        data-slot="citation"
        className={cn(
          "mx-0.5 inline-grid h-4 min-w-4 -translate-y-px place-items-center rounded-[5px] bg-secondary px-1 align-middle text-[11px] leading-none font-medium text-muted-foreground tabular-nums outline-none hover:bg-foreground hover:text-background focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-foreground aria-expanded:text-background",
          className,
        )}
        {...props}
      >
        {number}
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 flex-col gap-1.5 p-3 text-[13px]">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <SourceMark source={source} />
          <span className="truncate">{hostOf(source) ?? "In the workspace"}</span>
        </span>
        {url === undefined ? (
          <span className="font-medium text-pretty">{source.title}</span>
        ) : (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-pretty underline-offset-4 hover:underline"
          >
            {source.title}
          </a>
        )}
        {source.quote === undefined ? null : (
          <q className="line-clamp-5 text-muted-foreground">{source.quote}</q>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Everything an answer rests on, numbered as its citations are. */
export function Sources({
  sources,
  className,
  ...props
}: Omit<ComponentProps<"ol">, "children"> & { sources: ReadonlyArray<Source> }) {
  return (
    <ol
      data-slot="sources"
      className={cn("flex min-w-0 flex-col text-[13px]", className)}
      {...props}
    >
      {sources.map((source, index) => {
        const url = safe(source.url);
        const row = (
          <>
            <span className="w-4 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
              {index + 1}
            </span>
            <span className="self-center">
              <SourceMark source={source} />
            </span>
            <span className="min-w-0 truncate">{source.title}</span>
            <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
              {hostOf(source)}
            </span>
          </>
        );
        const shape = "flex min-w-0 items-baseline gap-2 rounded-lg px-1.5 py-1.5 leading-5";
        return (
          <li key={source.id}>
            {url === undefined ? (
              <span className={shape}>{row}</span>
            ) : (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className={cn(
                  shape,
                  "outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/70",
                )}
              >
                {row}
              </a>
            )}
          </li>
        );
      })}
    </ol>
  );
}
