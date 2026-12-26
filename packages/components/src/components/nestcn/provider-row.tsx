"use client";

// One provider in a list of them: who it is, how it stands, and its switch. A row is made of the
// slots of `ProviderRow`, which read what its `Root` was given. Pressing it opens it, where you
// say: under the row, most often.
import { ChevronDownIcon } from "lucide-react";
import { createContext, use, useMemo } from "react";
import type { ComponentProps, ReactNode } from "react";

import { AccentIcon, ProviderIcon } from "@/components/nestcn/provider-icon";
import { WorkingDots } from "@/components/nestcn/working";
import { Switch } from "@/components/ui/switch";
import type { ProviderStatus } from "@/lib/providers-page";
import { cn } from "@/lib/utils";

const STATUS: Record<
  ProviderStatus,
  { readonly label: string; readonly dot: string; readonly className?: string }
> = {
  ready: { label: "Ready", dot: "bg-success" },
  signed_out: { label: "Sign-in needed", dot: "bg-warning", className: "text-warning-foreground" },
  not_installed: { label: "Not installed", dot: "bg-muted-foreground/50" },
  failed: { label: "Does not start", dot: "bg-destructive", className: "text-destructive" },
  off: { label: "Off", dot: "bg-muted-foreground/50" },
  checking: { label: "Checking", dot: "bg-muted-foreground/50" },
};

interface RowState {
  readonly provider: string;
  readonly icon: string | undefined;
  readonly color: string | undefined;
  readonly status: ProviderStatus;
  readonly busy: string | undefined;
  readonly open: boolean;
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
  icon,
  color,
  status,
  busy,
  open = false,
  className,
  ...props
}: ComponentProps<"div"> & {
  /** What it is, for its icon: `claude`. */
  provider: string;
  /** The address of an image, for one that has no icon by that name. */
  icon?: string | undefined;
  /** What it is told apart by: `#rrggbb`. */
  color?: string | undefined;
  status: ProviderStatus;
  /** What is being done with it, in place of how it stands: "Installing". */
  busy?: string | undefined;
  /** Whether what there is to set of it is shown. */
  open?: boolean | undefined;
}) {
  const state = useMemo(
    () => ({ provider, icon, color, status, busy, open }),
    [provider, icon, color, status, busy, open],
  );
  return (
    <RowContext value={state}>
      <div
        data-slot="provider-row"
        data-status={status}
        data-open={open}
        className={cn("relative flex min-w-0 items-center gap-3 px-4 py-3 text-[13px]", className)}
        {...props}
      />
    </RowContext>
  );
}

/** Opens it. All of the row but the switch is pressed. */
function Trigger({ className, ...props }: ComponentProps<"button">) {
  const { open } = useRow();
  return (
    <button
      type="button"
      data-slot="provider-row-trigger"
      aria-expanded={open}
      className={cn(
        "flex min-w-0 flex-1 items-start gap-2.5 text-left outline-none after:absolute after:inset-0 after:transition-colors hover:after:bg-foreground/3 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
        className,
      )}
      {...props}
    />
  );
}

/** Its icon, with how it stands as a dot on the corner, which `Status` says in words. */
function Icon({
  children,
  className,
  ...props
}: ComponentProps<typeof ProviderIcon> & {
  /** In place of the icon there is by its name. */
  children?: ReactNode;
}) {
  const { provider, icon, color, status } = useRow();
  const off = status === "off" && "opacity-40 grayscale";
  return (
    <span className="relative mt-0.5 inline-grid shrink-0 place-items-center">
      <AccentIcon color={color} className={cn(off)}>
        {children ?? (
          <ProviderIcon
            of={provider}
            src={icon}
            className={cn("size-4 shrink-0", color === undefined && off, className)}
            {...props}
          />
        )}
      </AccentIcon>
      <span
        aria-hidden
        className={cn(
          "absolute -top-1 -left-1 size-2 rounded-full ring-2 ring-(--icon-ground,var(--card)) forced-color-adjust-none",
          STATUS[status].dot,
        )}
      />
    </span>
  );
}

/** Its name and version on a line, and how it stands under them. */
function Body({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="provider-row-body"
      className={cn(
        "flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-5",
        className,
      )}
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
        "min-w-0 truncate font-medium",
        status === "off" && "text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

function Version({ children, className, ...props }: ComponentProps<"span">) {
  return children === undefined ? null : (
    <span
      data-slot="provider-row-version"
      className={cn("shrink-0 font-mono text-xs text-muted-foreground", className)}
      {...props}
    >
      v{children}
    </span>
  );
}

/** How it stands, in words; in place of "Ready", what you say. */
function Status({ children, className, ...props }: ComponentProps<"span">) {
  const { status, busy: doing } = useRow();
  const busy = doing ?? (status === "checking" ? STATUS.checking.label : undefined);
  const { label, className: tone } = STATUS[status];
  return (
    <span
      data-slot="provider-row-status"
      className={cn(
        "flex min-w-0 basis-full items-center gap-1.5 text-xs text-muted-foreground",
        busy === undefined && tone,
        className,
      )}
      {...props}
    >
      {busy === undefined ? null : <WorkingDots />}
      <span className="min-w-0 truncate">
        {busy ?? (status === "ready" ? (children ?? label) : label)}
      </span>
    </span>
  );
}

/** Whether it is used at all. */
function Toggle({ className, ...props }: Omit<ComponentProps<typeof Switch>, "checked">) {
  const { status } = useRow();
  return (
    <Switch size="sm" checked={status !== "off"} className={cn("relative", className)} {...props} />
  );
}

/** Points up while it is open. The row is what is pressed. */
function Chevron({ className, ...props }: ComponentProps<typeof ChevronDownIcon>) {
  const { open } = useRow();
  return (
    <ChevronDownIcon
      aria-hidden
      className={cn(
        "pointer-events-none relative size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
        open && "rotate-180",
        className,
      )}
      {...props}
    />
  );
}

Root.displayName = "ProviderRow.Root";
Trigger.displayName = "ProviderRow.Trigger";
Icon.displayName = "ProviderRow.Icon";
Body.displayName = "ProviderRow.Body";
Title.displayName = "ProviderRow.Title";
Version.displayName = "ProviderRow.Version";
Status.displayName = "ProviderRow.Status";
Toggle.displayName = "ProviderRow.Toggle";
Chevron.displayName = "ProviderRow.Chevron";

export const ProviderRow = { Root, Trigger, Icon, Body, Title, Version, Status, Toggle, Chevron };
