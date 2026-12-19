// What the person arranged in this window (which thread is open, what is collapsed, drafts),
// kept in `localStorage`: a convenience of this machine, never Nest's record.
const PREFIX = "perch.";

export const load = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(PREFIX + key);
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
      localStorage.removeItem(PREFIX + key);
    } else {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    }
  } catch {
    // storage full or blocked: the window works without it
  }
};
