import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

/**
 * A light that goes around whatever it wraps while an agent works on it: a composer, a card, a
 * preview. Its corners are `rounded-2xl`, as a `Composer` has: give it the same ones as what is
 * inside, or two borders show.
 */
export function LiveBorder({
  active = true,
  className,
  children,
  ...props
}: ComponentProps<"div"> & { active?: boolean | undefined }) {
  return (
    <div data-slot="live-border" className={cn("relative rounded-2xl", className)} {...props}>
      {children}
      <span
        aria-hidden
        className={cn(
          // The gradient fills the box, and the mask leaves only its edge.
          "pointer-events-none absolute inset-0 rounded-[inherit] p-[1.5px] transition-opacity duration-300 [mask-clip:content-box,border-box] [mask-composite:exclude] [mask-image:linear-gradient(#000_0_0),linear-gradient(#000_0_0)]",
          "bg-[conic-gradient(from_var(--agent-angle),transparent_55%,var(--live)_85%,var(--live-foreground)_95%,transparent)]",
          active
            ? "animate-[agent-orbit_3s_linear_infinite] opacity-100 motion-reduce:animate-none motion-reduce:bg-none motion-reduce:bg-live"
            : "opacity-0",
        )}
      />
    </div>
  );
}
