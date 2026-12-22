import { useEffect, useState } from "react";

/** A number that goes up by one every `every` ms, and starts over at `count`. */
export function useStep(count: number, every: number): number {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setStep((was) => (was + 1) % count), every);
    return () => clearInterval(timer);
  }, [count, every]);
  return step;
}
