// The site's search: a button that says its keys, and the dialog they open.
import { formatForDisplay, useHotkey } from "@tanstack/react-hotkeys";
import { ClientOnly, Link, useNavigate } from "@tanstack/react-router";
import { SearchIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

import { entries } from "./demos";
import type { Entry } from "./demos";

const OPEN = "Mod+K";

const Key = ({ children }: { readonly children: string }) => (
  <kbd className="grid h-5 min-w-5 place-items-center rounded bg-secondary px-1 font-sans text-[11px] text-muted-foreground">
    {children}
  </kbd>
);

/** The items every word is in, those with it in their name first. */
const find = (query: string): ReadonlyArray<Entry> => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const named = ({ item }: Entry) =>
    words.every((word) => `${item.title} ${item.name}`.toLowerCase().includes(word));
  const found = entries.filter(({ item }) =>
    words.every((word) =>
      `${item.title} ${item.name} ${item.group} ${item.description}`.toLowerCase().includes(word),
    ),
  );
  return [...found.filter(named), ...found.filter((entry) => !named(entry))];
};

export function Search() {
  const [open, setOpen] = useState(false);
  useHotkey(OPEN, () => setOpen((was) => !was));
  useHotkey("/", () => setOpen(true));
  return (
    <>
      <button
        type="button"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={() => setOpen(true)}
        className="flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SearchIcon aria-hidden className="size-4" />
        Search
        <span aria-hidden className="ml-auto flex gap-1 max-md:hidden">
          {/* The key's name is the machine's, which a page rendered ahead does not know. */}
          <ClientOnly>
            <Key>{formatForDisplay("Mod")}</Key>
          </ClientOnly>
          <Key>K</Key>
        </span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="top-[14vh] flex max-h-[min(30rem,72vh)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        >
          <DialogTitle className="sr-only">Search components</DialogTitle>
          <Results onDone={() => setOpen(false)} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function Results({ onDone }: { readonly onDone: () => void }) {
  const id = useId();
  const navigate = useNavigate();
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const found = find(query);
  const move = (to: number) => {
    const next = (to + found.length) % Math.max(1, found.length);
    setActive(next);
    list.current?.children[next]?.scrollIntoView({ block: "nearest" });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(active + (event.key === "ArrowDown" ? 1 : -1));
    }
    const entry = found[active];
    if (event.key === "Enter" && !event.nativeEvent.isComposing && entry !== undefined) {
      event.preventDefault();
      void navigate({ to: "/components/$name", params: { name: entry.item.name } });
      onDone();
    }
  };
  return (
    <>
      <label className="flex h-12 shrink-0 items-center gap-3 border-b border-border px-4">
        <SearchIcon aria-hidden className="size-4 text-muted-foreground" />
        <input
          role="combobox"
          aria-label="Search components"
          aria-expanded
          aria-controls={id}
          aria-activedescendant={found.length === 0 ? undefined : `${id}-${active}`}
          placeholder="Search components"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
            list.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
        <Key>Esc</Key>
      </label>
      <div
        ref={list}
        id={id}
        role="listbox"
        aria-label="Components"
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
      >
        {found.map(({ item }, index) => (
          <Link
            key={item.name}
            id={`${id}-${index}`}
            role="option"
            aria-selected={index === active}
            tabIndex={-1}
            to="/components/$name"
            params={{ name: item.name }}
            preload={false}
            onClick={onDone}
            onPointerMove={() => setActive(index)}
            className="flex min-w-0 flex-col rounded-md px-3 py-2 text-[13px] aria-selected:bg-accent"
          >
            <span className="flex items-baseline gap-3">
              {item.title}
              <span className="ml-auto text-xs text-muted-foreground">{item.group}</span>
            </span>
            <span className="truncate text-xs text-muted-foreground">{item.description}</span>
          </Link>
        ))}
        {found.length === 0 ? (
          <p className="px-3 py-6 text-center text-[13px] text-muted-foreground">No results</p>
        ) : null}
      </div>
    </>
  );
}
