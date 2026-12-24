"use client";

// One provider in a list of them: who it is, whose account, how it stands, and its switch. A row
// is made of the slots of `ProviderRow`, which read what its `Root` was given. What there is to
// set opens under it.
import { createContext, use, useMemo } from "react";
import type { ComponentProps, ReactNode } from "react";

import { Fold, FoldChevron, FoldContent, FoldTrigger } from "@/components/nestcn/fold";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { WorkingDots } from "@/components/nestcn/working";
import { Switch } from "@/components/ui/switch";
import type { ProviderStatus } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

const STATUS: Record<ProviderStatus, { readonly label: string; readonly className?: string }> = {
  ready: { label: "Ready" },
  signed_out: { label: "Sign-in needed", className: "text-warning-foreground" },
  not_installed: { label: "Not installed" },
  failed: { label: "Does not start", className: "text-destructive" },
  off: { label: "Off" },
};

type Density = "default" | "compact";

interface RowState {
  readonly provider: string;
  readonly status: ProviderStatus;
  readonly checking: boolean;
  readonly density: Density;
}

const RowContext = createContext<RowState | null>(null);

const useRow = (): RowState => {
  const state = use(RowContext);
  if (state === null) {
    throw new Error("ProviderRow components must be used within ProviderRow.Root.");
  }
  return state;
};

function Root({
  provider,
  status,
  checking = false,
  density = "default",
  className,
  ...props
}: ComponentProps<typeof Fold> & {
  /** What it is, for its icon: `claude`. */
  provider: string;
  status: ProviderStatus;
  /** It is being asked how it is. */
  checking?: boolean | undefined;
  density?: Density | undefined;
}) {
  const state = useMemo(
    () => ({ provider, status, checking, density }),
    [provider, status, checking, density],
  );
  return (
    <RowContext value={state}>
      <Fold
        data-slot="provider-row"
        data-status={status}
        className={cn(
          "min-w-0 rounded-xl border border-border bg-card text-[13px] text-card-foreground",
          className,
        )}
        {...props}
      />
    </RowContext>
  );
}

/** The line itself: a grip, the trigger, and what is pressed apart from it. */
function Header({ className, ...props }: ComponentProps<"div">) {
  const { density } = useRow();
  return (
    <div
      data-slot="provider-row-header"
      className={cn(
        "flex min-w-0 items-center gap-2",
        density === "compact" ? "min-h-9 px-2" : "min-h-12 pr-3 pl-1.5",
        className,
      )}
      {...props}
    />
  );
}

function Trigger({ className, children, ...props }: ComponentProps<typeof FoldTrigger>) {
  return (
    <FoldTrigger
      data-slot="provider-row-trigger"
      className={cn("flex-1 items-baseline gap-2.5 self-stretch leading-5", className)}
      {...props}
    >
      {children}
      <FoldChevron />
    </FoldTrigger>
  );
}

function Icon({ className, ...props }: ComponentProps<typeof ProviderIcon>) {
  const { provider, status } = useRow();
  return (
    <ProviderIcon
      of={provider}
      className={cn("self-center", status === "off" && "opacity-40 grayscale", className)}
      {...props}
    />
  );
}

function Title({ className, ...props }: ComponentProps<"span">) {
  const { status } = useRow();
  return (
    <span
      data-slot="provider-row-title"
      className={cn(
        "max-w-full shrink-0 self-center truncate font-medium",
        status === "off" && "text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

/** Whose it is, or what it runs: the first to go where there is no room. */
function Detail({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="provider-row-detail"
      className={cn(
        "min-w-0 truncate self-center text-xs text-muted-foreground max-sm:hidden",
        className,
      )}
      {...props}
    />
  );
}

/** How it stands, in words; in place of "Ready", what you say: "62% left". */
function Status({
  children,
  className,
  ...props
}: ComponentProps<"span"> & { children?: ReactNode }) {
  const { status, checking } = useRow();
  const { label, className: tone } = STATUS[status];
  return (
    <span
      data-slot="provider-row-status"
      className={cn(
        "ml-auto inline-flex shrink-0 items-center gap-1.5 self-center text-xs text-muted-foreground tabular-nums",
        checking ? undefined : tone,
        className,
      )}
      {...props}
    >
      {checking ? (
        <>
          <WorkingDots />
          Checking
        </>
      ) : status === "ready" ? (
        (children ?? label)
      ) : (
        label
      )}
    </span>
  );
}

/** Whether it is used at all. */
function Toggle(props: Omit<ComponentProps<typeof Switch>, "checked">) {
  const { status } = useRow();
  return <Switch size="sm" checked={status !== "off"} {...props} />;
}

function Content({ className, ...props }: ComponentProps<typeof FoldContent>) {
  return (
    <FoldContent
      data-slot="provider-row-content"
      className={cn("border-t border-border px-4 py-4", className)}
      {...props}
    />
  );
}

Root.displayName = "ProviderRow.Root";
Header.displayName = "ProviderRow.Header";
Trigger.displayName = "ProviderRow.Trigger";
Icon.displayName = "ProviderRow.Icon";
Title.displayName = "ProviderRow.Title";
Detail.displayName = "ProviderRow.Detail";
Status.displayName = "ProviderRow.Status";
Toggle.displayName = "ProviderRow.Toggle";
Content.displayName = "ProviderRow.Content";

export const ProviderRow = {
  Root,
  Header,
  Trigger,
  Icon,
  Title,
  Detail,
  Status,
  Toggle,
  Content,
};
