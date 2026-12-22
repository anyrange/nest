// A component running, and its code behind the other tab.
import { ClientOnly } from "@tanstack/react-router";
import { useState } from "react";

import { cn } from "@/lib/utils";

import { Files } from "./Code";
import type { Entry } from "./demos";

const views = ["Preview", "Code"] as const;

export function Example({
  entry,
  first = false,
}: {
  readonly entry: Entry;
  /** Only the first demo, for the list of them all. */
  readonly first?: boolean;
}) {
  const { demos } = entry;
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
            {shown.map(([caption, Demo]) => (
              <div key={caption} className="flex min-w-0 flex-col gap-4 px-4 py-6 sm:px-8 sm:py-8">
                {shown.length === 1 ? null : (
                  <span className="text-xs text-muted-foreground">{caption}</span>
                )}
                <div className="mx-auto w-full min-w-0 max-w-[40rem]">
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
