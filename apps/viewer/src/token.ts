// The token the API is asked with. It comes in the address's fragment, which is sent to no server,
// is taken out of it at once, and is kept for this tab alone.

/** What of the browser it takes, for a test to stand in. */
export interface Page {
  readonly location: Pick<Location, "hash" | "pathname" | "search">;
  readonly history: Pick<History, "replaceState" | "state">;
  readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** The Nest it is for: another behind the same address has its own. */
  readonly nest: string;
}

const keyOf = (page: Page) => `nest.token ${page.nest}`;

export const keepToken = (page: Page, token: string | undefined): void => {
  // A browser may refuse storage: the token then lasts as long as the page.
  try {
    if (token === undefined) {
      page.storage.removeItem(keyOf(page));
    } else {
      page.storage.setItem(keyOf(page), token);
    }
  } catch {
    // As above.
  }
};

/** The token in the fragment, which is then in the address and in its history no more. */
export const takeToken = (page: Page): string | undefined => {
  const { hash, pathname, search } = page.location;
  if (!/^#(?:.*&)?token=/.test(hash)) {
    return undefined;
  }
  // A plus is itself in a fragment, and not a space as in a query.
  const fragment = new URLSearchParams(hash.slice(1).replaceAll("+", "%2B"));
  const token = fragment.get("token")?.trim();
  fragment.delete("token");
  const rest = fragment.toString();
  page.history.replaceState(
    page.history.state,
    "",
    `${pathname}${search}${rest === "" ? "" : `#${rest}`}`,
  );
  if (token === undefined || token === "") {
    return undefined;
  }
  keepToken(page, token);
  return token;
};

/** The one this tab was given before. */
export const keptToken = (page: Page): string | undefined => {
  try {
    return page.storage.getItem(keyOf(page)) ?? undefined;
  } catch {
    return undefined;
  }
};
