"use client";

// Another thread, named in a sentence: its agent's icon and its title, which open it.
import type { ComponentProps, ReactNode } from "react";

import { AgentIcon } from "@/components/nestcn/provider-icon";
import type { AgentStatus } from "@/components/nestcn/provider-icon";
import { RowLink } from "@/components/nestcn/row-link";
import { cn } from "@/lib/utils";

export function ThreadLink({
  agent,
  status,
  children,
  className,
  ...props
}: Omit<ComponentProps<typeof RowLink>, "children"> & {
  /** Its harness or model: whose icon it gets. */
  agent?: string | undefined;
  /** Where it got to, as a dot on the icon. */
  status?: AgentStatus | undefined;
  /** Its title. */
  children: ReactNode;
}) {
  return (
    <RowLink
      data-slot="thread-link"
      className={cn(
        "inline rounded-sm text-left font-medium underline decoration-foreground/30 underline-offset-3 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring/70",
        className,
      )}
      {...props}
    >
      {agent === undefined ? null : (
        <AgentIcon of={agent} status={status} className="mr-1.5 size-3.5 align-[-0.15em]" />
      )}
      {children}
    </RowLink>
  );
}
