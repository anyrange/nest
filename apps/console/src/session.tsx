// What every view shares: the client, the place and how to go to another, and the beat that says
// to ask again.
import { createContext, useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import type { ReactNode } from "react";

import { toNestError } from "@nest/core/plain";
import type { NestError } from "@nest/core/plain";
import type { Telemetry } from "@nest/observability/connect";
import type { IssueFilter, LiveEvent } from "@nest/observability/Schemas";

import { changed, writePlace } from "./place.ts";
import type { Place } from "./place.ts";
import { lengthOf } from "./range.ts";

export interface Session {
  readonly client: Telemetry;
  /** Another client of the same telemetry, whose requests go by this `fetch`. */
  readonly connect: (by: typeof fetch) => Telemetry;
  readonly place: Place;
  /** Goes there. In place of where the reader is, Back does not come here again. */
  readonly go: (place: Place, options?: { readonly replace?: boolean }) => void;
  /** Asks everything of the view again. */
  readonly reload: () => void;
  /** How often that was. */
  readonly reloads: number;
  /** The token is not one it takes: another is asked for. */
  readonly refused: (error: NestError) => void;
}

const SessionContext = createContext<Session | undefined>(undefined);

export const SessionProvider = ({
  session,
  children,
}: {
  readonly session: Session;
  readonly children: ReactNode;
}) => <SessionContext value={session}>{children}</SessionContext>;

export const useSession = (): Session => {
  const session = useContext(SessionContext);
  if (session === undefined) {
    throw new Error("useSession outside a SessionProvider");
  }
  return session;
};

/** Changes some of the place. */
export const useNarrow = () => {
  const { place, go } = useSession();
  return (changes: Parameters<typeof changed>[1], options?: { readonly replace?: boolean }) =>
    go(changed(place, changes), options);
};

/** What a link to a place takes. */
export const useLink = () => {
  const { go } = useSession();
  return (place: Place) => ({ href: writePlace(place), onPress: () => go(place) });
};

// --- asking ------------------------------------------------------------------------------------

export interface Asked<A> {
  /** The last answer, of what was asked before while another is on its way. */
  readonly data: A | undefined;
  /** Why there was none. `data` stays. */
  readonly error: NestError | undefined;
  /** What is asked has changed, or was never answered: `data` is not of it. */
  readonly loading: boolean;
}

interface Answer<A> extends Asked<A> {
  readonly key: string | undefined;
}

/**
 * The answer to a question, asked again when its `key` changes, and quietly when `beat` does.
 * One question is on its way at a time: a beat that comes meanwhile is one more after it.
 */
export const useAsk = <A,>(
  key: string | undefined,
  question: (client: Telemetry, signal: AbortSignal) => Promise<A>,
  beat = 0,
): Asked<A> => {
  const { client, refused, reloads } = useSession();
  const [answer, setAnswer] = useState<Answer<A>>({
    key: undefined,
    data: undefined,
    error: undefined,
    loading: true,
  });
  const ask = useRef<() => void>(undefined);
  const answered = useEffectEvent((signal: AbortSignal) => question(client, signal));
  useEffect(() => {
    if (key === undefined) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    let again = false;
    const run = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const data = await answered(signal);
        if (!signal.aborted) {
          setAnswer({ key, data, error: undefined, loading: false });
        }
      } catch (error_) {
        if (!signal.aborted) {
          const error = toNestError(error_);
          setAnswer((was) => ({ key, data: was.data, error, loading: false }));
          if (error.reason === "unauthorized") {
            refused(error);
          }
        }
      }
      busy = false;
      if (again && !signal.aborted) {
        again = false;
        void run();
      }
    };
    ask.current = () => void run();
    void run();
    return () => {
      ask.current = undefined;
      controller.abort();
    };
  }, [client, key, refused]);
  const beats = `${reloads}:${beat}`;
  const beaten = useRef(beats);
  useEffect(() => {
    if (beaten.current !== beats) {
      beaten.current = beats;
      ask.current?.();
    }
  }, [beats]);
  return { data: answer.data, error: answer.error, loading: answer.key !== key };
};

interface Page<Item> {
  readonly items: ReadonlyArray<Item>;
  readonly next?: string;
}

const PAGE = 50;
/** The most the API gives at once: a list longer than this is only asked again by hand. */
const MOST = 500;

/** A list by pages. Asked again, it is as long as it was. */
export const usePages = <Item,>(
  key: string,
  question: (
    client: Telemetry,
    page: { readonly limit: number; readonly cursor?: string },
    signal: AbortSignal,
  ) => Promise<Page<Item>>,
  beat = 0,
) => {
  const { client } = useSession();
  const [after, setAfter] = useState<{
    readonly of: Page<Item> | undefined;
    readonly items: ReadonlyArray<Item>;
    readonly next: string | undefined;
    readonly loading: boolean;
    readonly error: NestError | undefined;
  }>();
  /** How many rows there are, for the next time all of them are asked for. */
  const length = useRef({ key, count: 0 });
  const [held, setHeld] = useState(beat);
  useEffect(() => {
    if (length.current.count <= MOST) {
      setHeld(beat);
    }
  }, [beat]);
  const first = useAsk(
    key,
    (asking, signal) => {
      const count = length.current.key === key ? length.current.count : 0;
      return question(asking, { limit: Math.min(MOST, Math.max(PAGE, count)) }, signal);
    },
    held,
  );
  // What came after another first page is not after this one.
  const rest = after?.of === first.data ? after : undefined;
  const items = [...(first.data?.items ?? []), ...(rest?.items ?? [])];
  const next = rest === undefined ? first.data?.next : rest.next;
  useEffect(() => {
    length.current = { key, count: items.length };
  }, [key, items.length]);
  const controller = useRef<AbortController>(undefined);
  useEffect(() => () => controller.current?.abort(), [key]);

  const more = async () => {
    const page = first.data;
    if (next === undefined || page === undefined || rest?.loading === true) {
      return;
    }
    const was = { of: page, items: rest?.items ?? [], next };
    controller.current = new AbortController();
    const { signal } = controller.current;
    setAfter({ ...was, loading: true, error: undefined });
    try {
      const got = await question(client, { limit: PAGE, cursor: next }, signal);
      setAfter((now) =>
        now?.of === page
          ? {
              ...was,
              items: [...was.items, ...got.items],
              next: got.next,
              loading: false,
              error: undefined,
            }
          : now,
      );
    } catch (error) {
      if (!signal.aborted) {
        setAfter((now) =>
          now?.of === page ? { ...was, loading: false, error: toNestError(error) } : now,
        );
      }
    }
  };
  return {
    items,
    /** The rows are of what was asked before. */
    stale: first.loading && first.data !== undefined,
    loading: (first.loading && first.data === undefined) || rest?.loading === true,
    /** Why the rows there are could not be read again: said over them, as their end is far off. */
    outdated: items.length > 0 ? first.error : undefined,
    /** Why there are none, or no more. */
    error: items.length > 0 ? rest?.error : first.error,
    failedMore: items.length > 0 && rest?.error !== undefined,
    more: next === undefined ? undefined : () => void more(),
  };
};

// --- following ---------------------------------------------------------------------------------

const useVisible = () => {
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const look = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);
  return visible;
};

/** How the connection is. It is made again by itself; one that is closed will not be. */
export type Following = "connecting" | "open" | "closed";

/**
 * Calls `onEvent` with what is written from now on that matches, while the page is looked at, and
 * `onOpen` each time it is connected: what came before that was not told.
 */
export const useFollow = ({
  filter,
  types,
  enabled = true,
  hidden = false,
  onEvent,
  onOpen,
}: {
  readonly filter: IssueFilter;
  readonly types: ReadonlyArray<LiveEvent["type"]>;
  readonly enabled?: boolean;
  /** Goes on while the page is not looked at. */
  readonly hidden?: boolean;
  readonly onEvent: (event: LiveEvent) => void;
  readonly onOpen?: () => void;
}): { readonly connection: Following; readonly error: NestError | undefined } => {
  const { connect, refused, reloads } = useSession();
  const [state, setState] = useState<{
    readonly connection: Following;
    readonly error: NestError | undefined;
  }>({ connection: "connecting", error: undefined });
  const visible = useVisible();
  const on = enabled && types.length > 0 && (visible || hidden);
  const asked = useEffectEvent(() => ({ filter, types }));
  const told = useEffectEvent(onEvent);
  const opened = useEffectEvent(() => onOpen?.());
  const key = JSON.stringify([filter, types]);
  useEffect(() => {
    if (!on) {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const say = (connection: Following) => {
      if (!signal.aborted) {
        setState({ connection, error: undefined });
      }
    };
    // The stream says nothing of its connection, so its requests are watched: each is a try.
    const watched: typeof fetch = async (input, init) => {
      say("connecting");
      const response = await fetch(input, init);
      if (response.ok) {
        say("open");
        opened();
      }
      return response;
    };
    const follow = async () => {
      try {
        const { filter: following, types: of } = asked();
        for await (const event of connect(watched).live(following, { types: of, signal })) {
          if (signal.aborted) {
            return;
          }
          told(event);
        }
      } catch (error_) {
        if (!signal.aborted) {
          const error = toNestError(error_);
          setState({ connection: "closed", error });
          if (error.reason === "unauthorized") {
            refused(error);
          }
        }
      }
    };
    void follow();
    return () => controller.abort();
  }, [connect, key, on, refused, reloads]);
  return state;
};

type Timer = ReturnType<typeof setTimeout>;

const SOON = 5000;

/**
 * Beats when what the view shows may have changed: `soon` for lists, and `later` for charts, which
 * a moment more changes the less the longer they are. With nothing written there is no beat, nor
 * of a range that has ended.
 */
export const useBeats = (
  filter: IssueFilter,
  types: ReadonlyArray<LiveEvent["type"]>,
  options: { readonly soonest?: number; readonly enabled?: boolean } = {},
) => {
  const { place } = useSession();
  const { soonest = SOON, enabled = place.range.to === undefined } = options;
  const [beats, setBeats] = useState({ soon: 0, later: 0 });
  const timers = useRef<{ soon?: Timer | undefined; later?: Timer | undefined }>({});
  const written = () => {
    const slow = Math.max(3 * soonest, lengthOf(place.range, Date.now()) / 500);
    timers.current.soon ??= setTimeout(() => {
      timers.current.soon = undefined;
      setBeats((was) => ({ ...was, soon: was.soon + 1 }));
    }, soonest);
    timers.current.later ??= setTimeout(() => {
      timers.current.later = undefined;
      setBeats((was) => ({ ...was, later: was.later + 1 }));
    }, slow);
  };
  useEffect(() => {
    const held = timers.current;
    return () => {
      clearTimeout(held.soon);
      clearTimeout(held.later);
      held.soon = undefined;
      held.later = undefined;
    };
  }, []);
  const opened = useRef(false);
  const { connection } = useFollow({
    filter,
    types,
    enabled,
    onEvent: written,
    // The first time, the lists were just read.
    onOpen: () => {
      if (opened.current) {
        written();
      }
      opened.current = true;
    },
  });
  return { ...beats, connection };
};
