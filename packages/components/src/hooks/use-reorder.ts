"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps, RefObject } from "react";

const moved = <T>(list: ReadonlyArray<T>, from: number, to: number): ReadonlyArray<T> => {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
};

export interface Reorder<T, E extends HTMLElement> {
  /** The items in the order to draw them in: the person's own while a row is held. */
  readonly items: ReadonlyArray<T>;
  /** For the element whose children are the rows, one each and nothing else. */
  readonly list: RefObject<E | null>;
  readonly isHeld: (item: T) => boolean;
  /** For the button a row is moved by: it is dragged, or takes the arrow keys. */
  readonly gripProps: (index: number) => ComponentProps<"button">;
  /** What to say of the last move, in a `role="status"`. */
  readonly said: string;
}

/** A list whose order a person sets, by dragging a grip or with the arrow keys on it. */
export function useReorder<T, E extends HTMLElement = HTMLElement>({
  items: saved,
  idOf,
  nameOf,
  onReorder,
}: {
  readonly items: ReadonlyArray<T>;
  readonly idOf: (item: T) => string;
  readonly nameOf: (item: T) => string;
  /** Called once for a move: when the row is let go. */
  readonly onReorder: (items: ReadonlyArray<T>) => void;
}): Reorder<T, E> {
  const list = useRef<E>(null);
  // The row that is held, and the pointer that holds it.
  const [dragging, setDragging] = useState<{ readonly id: string; readonly pointer: number }>();
  // The order of ids while a row is held. It is the person's, not yet the setting.
  const [held, setHeld] = useState<ReadonlyArray<string>>();
  const [said, setSaid] = useState("");
  const order = new Map(held?.map((id, index) => [id, index]));
  // One that came meanwhile goes last.
  const placeOf = (item: T) => order.get(idOf(item)) ?? order.size;
  const items = held === undefined ? saved : saved.toSorted((a, b) => placeOf(a) - placeOf(b));
  const move = (from: number, to: number, commit: (next: ReadonlyArray<T>) => void) => {
    const item = items[from];
    if (item === undefined || to < 0 || to >= items.length || to === from) {
      return;
    }
    commit(moved(items, from, to));
    setSaid(`${nameOf(item)} is now ${to + 1} of ${items.length}`);
  };
  const drag = (event: PointerEvent) => {
    const from = items.findIndex((item) => idOf(item) === dragging?.id);
    if (from === -1 || list.current === null) {
      return;
    }
    // The row whose middle the pointer has crossed is the place it takes.
    const middles = [...list.current.children].map((row) => {
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    const above = middles.filter((middle, index) => index !== from && event.clientY > middle);
    move(from, above.length, (next) => setHeld(next.map(idOf)));
  };
  const drop = (keep: boolean) => {
    if (keep && items.some((item, index) => item !== saved[index])) {
      onReorder(items);
    } else {
      setSaid("");
    }
    setHeld(undefined);
    setDragging(undefined);
  };
  // On the window: a row that changes places loses the pointer it captured.
  useLayoutEffect(() => {
    if (dragging === undefined) {
      return;
    }
    const holds = (act: (event: PointerEvent) => void) => (event: PointerEvent) => {
      if (event.pointerId === dragging.pointer) {
        act(event);
      }
    };
    const stop = new AbortController();
    const { signal } = stop;
    window.addEventListener("pointermove", holds(drag), { signal });
    window.addEventListener(
      "pointerup",
      holds(() => drop(true)),
      { signal },
    );
    window.addEventListener(
      "pointercancel",
      holds(() => drop(false)),
      { signal },
    );
    return () => stop.abort();
  });
  return {
    items,
    list,
    said,
    isHeld: (item) => idOf(item) === dragging?.id,
    gripProps: (index) => {
      const item = items[index];
      return {
        type: "button",
        "aria-label":
          item === undefined ? "Move" : `Move ${nameOf(item)}, ${index + 1} of ${items.length}`,
        onPointerDown: (event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(
            item === undefined ? undefined : { id: idOf(item), pointer: event.pointerId },
          );
        },
        onKeyDown: (event) => {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            move(index, index + (event.key === "ArrowUp" ? -1 : 1), onReorder);
          }
        },
      };
    },
  };
}
