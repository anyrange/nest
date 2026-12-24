// What the person arranged in this window (which thread is open, what is collapsed, drafts),
// kept in `localStorage`: a convenience of this machine, never Nest's record.
const PREFIX = "perch.";

/**
 * The machine the window is on, reached through this one; `undefined` for this one. It is read once:
 * changing it opens the page again (`actions.ts`), so nothing of one is ever shown as another's.
 */
export const machine: { readonly id: string; readonly name: string } | undefined = (() => {
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `switchMachine` with this type
    return (JSON.parse(localStorage.getItem(`${PREFIX}machine`) ?? "null") ?? undefined) as
      | { id: string; name: string }
      | undefined;
  } catch {
    return undefined;
  }
})();

/** What is of the window itself, whichever machine it is on; the rest is kept for each machine. */
const SHARED = new Set(["machine", "sidebar", "inspector", "inspectorTab"]);

const placeOf = (key: string): string =>
  machine === undefined || SHARED.has(key) ? PREFIX + key : `${PREFIX}${machine.id}.${key}`;

export const load = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(placeOf(key));
    if (raw === null) {
      return fallback;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `save` with the same key and type
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

export const save = (key: string, value: unknown) => {
  try {
    if (value === undefined) {
      localStorage.removeItem(placeOf(key));
    } else {
      localStorage.setItem(placeOf(key), JSON.stringify(value));
    }
  } catch {
    // storage full or blocked: the window works without it
  }
};
