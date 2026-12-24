"use client";

import { GripVerticalIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/** What a row is moved by. Its behaviour is `gripProps(index)` of `useReorder`. */
export function ReorderGrip({ className, ...props }: Omit<ComponentProps<"button">, "children">) {
  return (
    <button
      type="button"
      data-slot="reorder-grip"
      className={cn(
        "grid h-8 w-6 shrink-0 cursor-grab touch-none place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing",
        className,
      )}
      {...props}
    >
      <GripVerticalIcon aria-hidden className="size-4" />
    </button>
  );
}
