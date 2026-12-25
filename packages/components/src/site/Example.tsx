// A component running, and its code behind the other tab.
import { ClientOnly } from "@tanstack/react-router";
import { useState } from "react";

import { cn } from "@/lib/utils";

import { Files } from "./Code";
import { isSample } from "./demos";
import type { Entry } from "./demos";

/** Blocks that fill the height they are given. */
const screens = new Set(["agent-workspace", "agent-chat", "thread-sidebar"]);

/** Blocks that are a whole page themselves, and charts: laid out by the room they have. */
const isPage = ({ name, group }: Entry["item"]): boolean =>
  name === "providers-settings" || group === "Observability";

const views = ["Preview", "Code"] as const;

export function Example({
  entry,
  first = false,
}: {
  readonly entry: Entry;
  /** Only the first demo, for the list of them all. */
  readonly first?: boolean;
}) {
  const { demos, item } = entry;
  const sample = isSample(item);
  const [view, setView] = useState<(typeof views)[number]>(
    demos === undefined ? "Code" : "Preview",
  );
  const all = Object.entries(demos ?? {});
  const shown = first ? all.slice(0, 1) : all;
  return (
    <div className="flex min-w-0 flex-col">
      {demos === undefined ? null : (
        <div className="flex gap-4 pb-2">
          {views.map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={each === view}
              onClick={() => setView(each)}
              className={cn(
                "rounded-sm text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring",
                each === view
                  ? "font-medium text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {each}
            </button>
          ))}
        </div>
      )}
      <div className="min-w-0 rounded-lg border border-border">
        {view === "Code" ? (
          <Files entry={entry} />
        ) : (
          <div className="flex min-w-0 flex-col divide-y divide-border">
            {sample
              ? shown.map(([name, Block]) => (
                  <div
                    key={name}
                    className={cn(
                      "min-w-0 overflow-hidden rounded-lg",
                      screens.has(item.name) ? "h-[44rem] max-h-[85dvh]" : "p-4 sm:p-6",
                      item.name === "thread-sidebar" && "max-w-72",
                    )}
                  >
                    <ClientOnly fallback={null}>
                      <Block />
                    </ClientOnly>
                  </div>
                ))
              : shown.map(([caption, Demo]) => (
                  <div
                    key={caption}
                    className="flex min-w-0 flex-col gap-4 px-4 py-6 sm:px-8 sm:py-8"
                  >
                    {shown.length === 1 ? null : (
                      <span className="text-xs text-muted-foreground">{caption}</span>
                    )}
                    <div
                      className={cn(
                        "mx-auto w-full min-w-0",
                        isPage(item) ? "max-w-5xl" : "max-w-[40rem]",
                      )}
                    >
                      {/* Clocks and streams, which would not match a page rendered ahead. */}
                      <ClientOnly fallback={<div className="h-24" />}>
                        <Demo />
                      </ClientOnly>
                    </div>
                  </div>
                ))}
          </div>
        )}
      </div>
    </div>
  );
}
