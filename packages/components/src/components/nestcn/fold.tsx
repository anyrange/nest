"use client";

// A line that opens. Transcripts are mostly these, so it is one button and one grid row: it
// animates to its content's own height, mounts that content the first time it is opened, and
// keeps it out of the tab order while shut.
import { ChevronRightIcon } from "lucide-react";
import { createContext, use, useId, useMemo, useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

interface FoldState {
  readonly id: string;
  readonly open: boolean;
  readonly opened: boolean;
  readonly toggle: () => void;
}

const FoldContext = createContext<FoldState | null>(null);

const useFold = () => {
  const state = use(FoldContext);
  if (state === null) {
    throw new Error("FoldTrigger and FoldContent go inside a Fold.");
  }
  return state;
};

export function Fold({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  ...props
}: ComponentProps<"div"> & {
  open?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const id = useId();
  const [own, setOwn] = useState(defaultOpen);
  const open = controlled ?? own;
  const [opened, setOpened] = useState(open);
  if (open && !opened) {
    setOpened(true);
  }
  const state = useMemo(
    () => ({
      id,
      open,
      opened,
      toggle: () => {
        setOwn(!open);
        onOpenChange?.(!open);
      },
    }),
    [id, open, opened, onOpenChange],
  );
  return (
    <FoldContext value={state}>
      <div data-slot="fold" data-open={open ? "" : undefined} {...props} />
    </FoldContext>
  );
}

export function FoldTrigger({ className, onClick, ...props }: ComponentProps<"button">) {
  const { id, open, toggle } = useFold();
  return (
    <button
      type="button"
      data-slot="fold-trigger"
      aria-expanded={open}
      aria-controls={id}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          toggle();
        }
      }}
      className={cn(
        "group/fold flex min-w-0 items-center gap-1.5 rounded-md text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/70 disabled:cursor-default",
        className,
      )}
      {...props}
    />
  );
}

export function FoldChevron({ className, ...props }: ComponentProps<typeof ChevronRightIcon>) {
  return (
    <ChevronRightIcon
      aria-hidden
      className={cn(
        "size-3.5 shrink-0 self-center text-muted-foreground transition-transform duration-200 group-disabled/fold:hidden group-aria-expanded/fold:rotate-90 motion-reduce:transition-none",
        className,
      )}
      {...props}
    />
  );
}

export function FoldContent({ className, children, ...props }: ComponentProps<"div">) {
  const { id, open, opened } = useFold();
  return (
    <div
      id={id}
      data-slot="fold-content"
      inert={!open}
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
      )}
    >
      <div className="min-h-0 min-w-0 overflow-hidden">
        {opened ? (
          <div className={className} {...props}>
            {children}
          </div>
        ) : null}
      </div>
    </div>
  );
}
