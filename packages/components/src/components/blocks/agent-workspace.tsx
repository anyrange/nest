"use client";

// A coding agent's whole window: threads, the one that is open, and what it changed and started.
// The side panes leave as the room does.
import { PanelRightIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { AgentChat } from "@/components/blocks/agent-chat";
import { ThreadSidebar } from "@/components/blocks/thread-sidebar";
import type { SidebarThread } from "@/components/blocks/thread-sidebar";
import { AgentLineage } from "@/components/nestcn/agent-lineage";
import type { LineageAgent } from "@/components/nestcn/agent-lineage";
import { PatchDiff } from "@/components/nestcn/diff";
import { ThreadAction } from "@/components/nestcn/thread-list";
import { cn } from "@/lib/utils";

const patch = `diff --git a/src/checkout/total.ts b/src/checkout/total.ts
--- a/src/checkout/total.ts
+++ b/src/checkout/total.ts
@@ -12,5 +12,5 @@ export const total = (cart: Cart, coupon?: Coupon) => {
   const sum = cart.lines.reduce((all, line) => all + line.price, 0);
-  const discounted = applyCoupon(sum, coupon);
-  return round(discounted - discount(coupon));
+  const valid = isExpired(coupon) ? undefined : coupon;
+  return round(applyCoupon(sum, valid));
 };
`;

const agents: ReadonlyArray<LineageAgent> = [
  {
    id: "review",
    title: "Review the change",
    of: "codex",
    status: "running",
    detail: "Reading coupon.ts",
  },
  {
    id: "cases",
    title: "List the coupon cases",
    of: "claude",
    status: "done",
    detail: "Found 4 cases",
    durationMs: 38_000,
  },
  {
    id: "docs",
    title: "Update the changelog",
    of: "antigravity",
    status: "done",
    detail: "One entry",
    durationMs: 21_000,
  },
];

const tabs = ["Changes", "Agents"] as const;

export function AgentWorkspace({ className, ...props }: Omit<ComponentProps<"div">, "children">) {
  const [thread, setThread] = useState<Pick<SidebarThread, "id" | "title" | "branch">>({
    id: "coupon",
    title: "Fix the coupon total",
    branch: "fix/coupon-total",
  });
  const [tab, setTab] = useState<(typeof tabs)[number]>("Changes");
  const [panel, setPanel] = useState(true);
  return (
    <div
      data-slot="agent-workspace"
      className={cn("@container h-full min-h-0 min-w-0 bg-background", className)}
      {...props}
    >
      <div className="flex h-full min-h-0">
        <ThreadSidebar
          activeId={thread.id}
          onSelect={setThread}
          className="w-64 shrink-0 border-r border-border @max-2xl:hidden"
        />
        <div className="relative min-w-0 flex-1">
          <AgentChat key={thread.id} title={thread.title} branch={thread.branch} />
          <ThreadAction
            icon={<PanelRightIcon />}
            label={panel ? "Hide the panel" : "Show the panel"}
            aria-pressed={panel}
            onClick={() => setPanel(!panel)}
            className="absolute top-2.5 right-3 @max-5xl:hidden"
          />
        </div>
        {panel ? (
          <aside className="flex w-88 shrink-0 flex-col border-l border-border @max-5xl:hidden">
            <div className="flex h-11 shrink-0 items-center gap-1 px-3">
              {tabs.map((each) => (
                <button
                  key={each}
                  type="button"
                  aria-pressed={each === tab}
                  onClick={() => setTab(each)}
                  className="h-7 rounded-md px-2 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-accent aria-pressed:text-foreground"
                >
                  {each}
                </button>
              ))}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
              {tab === "Changes" ? (
                <PatchDiff patch={patch} />
              ) : (
                <AgentLineage title={thread.title} agents={agents} />
              )}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
