"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** How long what arrives is gathered before it is drawn. */
const GATHER_MS = 100;

export interface Tail<Row> {
  /** The last ones, oldest first. */
  readonly rows: ReadonlyArray<Row>;
  /** Whether what arrives is added at once. */
  readonly following: boolean;
  readonly onFollowingChange: (following: boolean) => void;
  /** How many arrived since it was paused. */
  readonly waiting: number;
  readonly push: (...rows: ReadonlyArray<Row>) => void;
  readonly clear: () => void;
}

/**
 * The end of a stream: what is pushed to it, a few times a second however fast it comes, and never
 * more than `limit`. Paused, it changes nothing that is on the screen and keeps count.
 * Its functions stay the same from one render to the next, so an effect may subscribe with `push`.
 */
export function useTail<Row>(limit = 1000): Tail<Row> {
  const [rows, setRows] = useState<ReadonlyArray<Row>>([]);
  const [following, setFollowing] = useState(true);
  const [waiting, setWaiting] = useState(0);
  const held = useRef<ReadonlyArray<Row>>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const follows = useRef(true);
  /** How many came since the last were drawn, those let go of among them. */
  const arrived = useRef(0);

  const flush = useCallback(() => {
    timer.current = undefined;
    if (follows.current) {
      const fresh = held.current;
      held.current = [];
      arrived.current = 0;
      setRows((was) => [...was, ...fresh].slice(-limit));
      setWaiting(0);
    } else {
      setWaiting(arrived.current);
    }
  }, [limit]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );

  const onFollowingChange = useCallback(
    (next: boolean) => {
      follows.current = next;
      setFollowing(next);
      flush();
    },
    [flush],
  );
  const push = useCallback(
    (...fresh: ReadonlyArray<Row>) => {
      held.current = [...held.current, ...fresh].slice(-limit);
      arrived.current += fresh.length;
      timer.current ??= setTimeout(flush, GATHER_MS);
    },
    [flush, limit],
  );
  const clear = useCallback(() => {
    held.current = [];
    arrived.current = 0;
    setRows([]);
    setWaiting(0);
  }, []);
  return { rows, following, onFollowingChange, waiting, push, clear };
}
