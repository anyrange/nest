import { useEffect, useEffectEvent, useState } from "react";

import { useNarrow, useSession } from "./session.tsx";

/** What is typed, which the address and the questions follow once it rests. */
export const useQuery = (): readonly [string, (query: string) => void] => {
  const { place } = useSession();
  const narrow = useNarrow();
  const [text, setText] = useState(place.q ?? "");
  const [said, setSaid] = useState(place.q);
  if (said !== place.q) {
    // Back, or a link.
    setSaid(place.q);
    setText(place.q ?? "");
  }
  const follow = useEffectEvent((next: string | undefined) => {
    if (next !== place.q) {
      setSaid(next);
      narrow({ q: next }, { replace: true });
    }
  });
  useEffect(() => {
    const timer = setTimeout(() => follow(text.trim() === "" ? undefined : text.trim()), 300);
    return () => clearTimeout(timer);
  }, [text]);
  return [text, setText];
};
