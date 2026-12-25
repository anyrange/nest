import { describe, expect, it } from "vite-plus/test";

import { keepToken, keptToken, takeToken } from "../src/token.ts";
import type { Page } from "../src/token.ts";

/** A tab at an address, whose history has what it was replaced with. */
const open = (address: string, nest = "https://box.example/nest/") => {
  const at = new URL(address, nest);
  const kept = new Map<string, string>();
  const replaced: Array<string> = [];
  const page: Page = {
    location: at,
    history: {
      state: null,
      replaceState: (_state, _title, next) => {
        replaced.push(String(next));
      },
    },
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
    nest,
  };
  return { page, replaced };
};

describe("the token in the address", () => {
  it("is taken out of it at once, and kept for the tab", () => {
    const { page, replaced } = open("viewer/?view=logs#token=nest_abc");
    expect(takeToken(page)).toBe("nest_abc");
    expect(replaced).toEqual(["/nest/viewer/?view=logs"]);
    expect(keptToken(page)).toBe("nest_abc");
  });

  it("is what was given, with a plus or an escape in it", () => {
    expect(takeToken(open("viewer/#token=a+b/c=").page)).toBe("a+b/c=");
    expect(takeToken(open("viewer/#token=a%2Bb%20").page)).toBe("a+b");
  });

  it("leaves the rest of the fragment, and an address with none as it is", () => {
    const some = open("viewer/#at=top&token=x");
    expect(takeToken(some.page)).toBe("x");
    expect(some.replaced).toEqual(["/nest/viewer/#at=top"]);
    const none = open("viewer/?q=token=x#mytoken=y");
    expect(takeToken(none.page)).toBeUndefined();
    expect(none.replaced).toEqual([]);
  });

  it("that says nothing is taken out too, and the one kept stays", () => {
    const { page, replaced } = open("viewer/#token=");
    keepToken(page, "before");
    expect(takeToken(page)).toBeUndefined();
    expect(replaced).toEqual(["/nest/viewer/"]);
    expect(keptToken(page)).toBe("before");
  });

  it("is not another Nest's, and is gone once signed out", () => {
    const { page } = open("viewer/");
    keepToken(page, "mine");
    expect(keptToken({ ...page, nest: "https://box.example/other/" })).toBeUndefined();
    keepToken(page, undefined);
    expect(keptToken(page)).toBeUndefined();
  });

  it("lasts for the page where the browser keeps nothing", () => {
    const refuse = () => {
      throw new Error("denied");
    };
    const { page } = open("viewer/#token=x");
    const closed = { ...page, storage: { getItem: refuse, setItem: refuse, removeItem: refuse } };
    expect(takeToken(closed)).toBe("x");
    expect(keptToken(closed)).toBeUndefined();
  });
});
