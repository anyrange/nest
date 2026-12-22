"use client";

// What a row of a list is pressed with: a link when it has an address, so it opens in a new tab
// as links do, and a button when it has none.
import type { HTMLAttributes, MouseEvent } from "react";

/** A click that asks for this page and not for a new tab, a window or a download. */
const plain = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;

export function RowLink({
  href,
  onPress,
  onClick,
  ...props
}: HTMLAttributes<HTMLElement> & {
  href?: string | undefined;
  /** Opens it in place. With an address too, the browser keeps the clicks that ask for a new tab. */
  onPress?: (() => void) | undefined;
}) {
  if (href === undefined) {
    return (
      <button
        type="button"
        disabled={onPress === undefined && onClick === undefined}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) {
            onPress?.();
          }
        }}
        {...props}
      />
    );
  }
  return (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (onPress !== undefined && !event.defaultPrevented && plain(event)) {
          event.preventDefault();
          onPress();
        }
      }}
      {...props}
    />
  );
}
