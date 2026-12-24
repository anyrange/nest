"use client";

// Text that is not for everyone who sees the screen, such as an email: blurred until it is
// pressed, and again after. While it is hidden the page has only made-up letters of the same
// shape, so it is not in what is copied, read aloud or found by a search.
import { useState } from "react";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

const LETTERS = "abcdefghjkmnpqrstuvwxyz";

/** Other letters in its place, always the same ones for a value: `ada@example.com`, `kqe@…`. */
export const standInFor = (value: string): string => {
  let seed = 7;
  for (const character of value) {
    seed = (seed * 31 + (character.codePointAt(0) ?? 0)) % 1_000_003;
  }
  return Array.from(value, (character) => {
    if (/[\s@.\-_]/u.test(character)) {
      return character;
    }
    seed = (seed * 48_271 + 11) % 1_000_003;
    return LETTERS.charAt(seed % LETTERS.length);
  }).join("");
};

export function RedactedText({
  value,
  label,
  defaultShown = false,
  className,
  onClick,
  ...props
}: Omit<ComponentProps<"button">, "value" | "children"> & {
  value: string;
  /** What it is, for its hint and for who does not see it: "email". */
  label: string;
  defaultShown?: boolean | undefined;
}) {
  const [shown, setShown] = useState(defaultShown);
  return (
    <button
      type="button"
      data-slot="redacted-text"
      data-shown={shown}
      title={shown ? `Hide ${label}` : `Show ${label}`}
      aria-label={shown ? undefined : `Show ${label}`}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          setShown(!shown);
        }
      }}
      className={cn(
        "inline max-w-full min-w-0 cursor-pointer truncate rounded-sm align-bottom outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      <span className={cn(!shown && "blur-[5px] select-none")}>
        {shown ? value : standInFor(value)}
      </span>
    </button>
  );
}
