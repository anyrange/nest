// Where the app is, in the URL's hash, so a reload comes back to it.
export type Route =
  | { readonly view: "home" }
  | { readonly view: "new"; readonly project: string }
  | { readonly view: "thread"; readonly thread: string }
  | { readonly view: "bench" };

export const parseRoute = (hash: string): Route => {
  const [, view, id] = hash.replace(/^#/, "").split("/");
  if (view === "thread" && id !== undefined && id !== "") {
    return { view: "thread", thread: id };
  }
  if (view === "new" && id !== undefined && id !== "") {
    return { view: "new", project: id };
  }
  if (view === "bench") {
    return { view: "bench" };
  }
  return { view: "home" };
};

export const hashOf = (route: Route) => {
  switch (route.view) {
    case "thread":
      return `#/thread/${route.thread}`;
    case "new":
      return `#/new/${route.project}`;
    case "bench":
      return "#/bench";
    case "home":
      return "#/";
  }
};
