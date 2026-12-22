// The list of items at the left, and the page at the right.
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { MoonIcon, SunIcon } from "lucide-react";
import { useEffect } from "react";
import type { ReactNode } from "react";

import { groups, sectionOf } from "@/registry/items";

import { entries } from "./demos";
import { Search } from "./Search";

const iconButton =
  "grid size-7 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

export function Site({ children }: { readonly children: ReactNode }) {
  const hash = useRouterState({ select: ({ location }) => location.hash });
  useEffect(() => {
    // The examples passed over on the way to a section get their real heights once they are, which
    // moves its heading: go there once more.
    const frame = requestAnimationFrame(() => document.getElementById(hash)?.scrollIntoView());
    return () => cancelAnimationFrame(frame);
  }, [hash]);
  return (
    <div className="grid h-dvh grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]">
      <header className="flex h-12 items-center gap-1 border-b border-border px-4">
        <Link
          to="/"
          className="mr-auto flex items-center gap-2 rounded-md font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <img src="/logo.svg" alt="" className="size-5" />
          nestcn
        </Link>
        <Link
          to="/blocks"
          className="rounded-md px-2 py-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current]:text-foreground"
        >
          Blocks
        </Link>
        <Link
          to="/usage"
          className="rounded-md px-2 py-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current]:text-foreground"
        >
          Usage
        </Link>
        <a
          href="https://github.com/anyrange/nest/tree/main/packages/components"
          className="rounded-md px-2 py-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          GitHub
        </a>
        <ThemeButton />
      </header>
      <div className="grid min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[14rem_minmax(0,1fr)] md:grid-rows-1">
        <Nav />
        <main data-scroll-restoration-id="page" className="overflow-y-auto">
          {children}
        </main>
      </div>
    </div>
  );
}

function Nav() {
  const navigate = useNavigate();
  const path = useRouterState({ select: ({ location }) => location.pathname });
  const route = /^\/components\/([^/]+)/.exec(path)?.[1] ?? "";
  return (
    <nav
      aria-label="Components"
      className="flex min-h-0 flex-col border-border max-md:border-b md:border-r"
    >
      <div className="p-3 max-md:pb-0">
        <Search />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-8 max-md:hidden">
        {groups.map((group) => {
          const inGroup = entries.filter(({ item }) => item.group === group);
          return (
            <section key={group} className="pb-5">
              <h2 className="px-2 pb-1.5 text-[13px] font-medium">
                <Link
                  {...(group === "Blocks"
                    ? { to: "/blocks" }
                    : { to: "/", hash: sectionOf(group) })}
                  // The address may be this one already: go there all the same.
                  onClick={() => document.getElementById(sectionOf(group))?.scrollIntoView()}
                  className="flex items-baseline justify-between border-b border-border py-1.5 outline-none hover:border-foreground/40 focus-visible:border-ring"
                >
                  {group}
                  <span className="font-normal text-muted-foreground tabular-nums">
                    {inGroup.length}
                  </span>
                </Link>
              </h2>
              <ul>
                {inGroup.map(({ item }) => (
                  <li key={item.name}>
                    <Link
                      to="/components/$name"
                      params={{ name: item.name }}
                      className="block truncate rounded-md px-2 py-1 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-secondary aria-[current]:text-foreground"
                    >
                      {item.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      <select
        aria-label="Go to a component"
        value={route}
        onChange={(event) => {
          const name = event.target.value;
          void (name === ""
            ? navigate({ to: "/" })
            : navigate({ to: "/components/$name", params: { name } }));
        }}
        className="mx-4 my-2 h-9 rounded-md border border-input bg-background px-2 md:hidden"
      >
        <option value="">All components</option>
        {entries.map(({ item }) => (
          <option key={item.name} value={item.name}>
            {item.title}
          </option>
        ))}
      </select>
    </nav>
  );
}

function ThemeButton() {
  return (
    <button
      type="button"
      aria-label="Switch theme"
      onClick={() => {
        const dark = document.documentElement.classList.toggle("dark");
        localStorage.setItem("theme", dark ? "dark" : "light");
      }}
      className={iconButton}
    >
      <SunIcon className="hidden size-4 dark:block" />
      <MoonIcon className="size-4 dark:hidden" />
    </button>
  );
}
