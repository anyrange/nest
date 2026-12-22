"use client";

import { useEffect, useState } from "react";

/** The time, read again every `every` milliseconds while `running`. */
export function useNow(running = true, every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) {
      return;
    }
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, every);
    return () => clearInterval(timer);
  }, [running, every]);
  return now;
}
