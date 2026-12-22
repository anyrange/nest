// The code beside a preview, and the command that installs it.
import { useEffect, useState, useSyncExternalStore } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { Highlight, languageOf } from "@/components/nestcn/highlight";
import { cn } from "@/lib/utils";

import { readFiles } from "./demos";
import type { Entry, SourceFile } from "./demos";

function Tab({
  selected,
  onSelect,
  children,
}: {
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly children: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        "h-7 shrink-0 rounded-md px-2 font-mono text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
        selected ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** An item's files, one at a time. */
export function Files({ entry }: { readonly entry: Entry }) {
  const [files, setFiles] = useState<ReadonlyArray<SourceFile>>([]);
  const [name, setName] = useState<string>();
  useEffect(() => {
    let live = true;
    void readFiles(entry).then((read) => {
      if (live) {
        setFiles(read);
      }
    });
    return () => {
      live = false;
    };
  }, [entry]);
  const file = files.find((each) => each.name === name) ?? files[0];
  return (
    <div className="min-w-0">
      <div className="flex h-10 items-center gap-1 border-b border-border px-2">
        <div className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {files.map((each) => (
            <Tab key={each.name} selected={each === file} onSelect={() => setName(each.name)}>
              {each.name}
            </Tab>
          ))}
        </div>
        <CopyButton text={file?.code ?? ""} label="Copy file" />
      </div>
      <pre
        tabIndex={0}
        className="h-[28rem] overflow-auto p-4 font-mono text-[12.5px] leading-[1.6] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {file === undefined ? null : <Highlight code={file.code} lang={languageOf(file.name)} />}
      </pre>
    </div>
  );
}

const MANAGERS = {
  pnpm: "pnpm dlx",
  npm: "npx",
  yarn: "yarn dlx",
  bun: "bunx --bun",
} as const;
type Manager = keyof typeof MANAGERS;
const managers: ReadonlyArray<Manager> = ["pnpm", "npm", "yarn", "bun"];

// Every command on the page changes together, and the choice is kept.
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readManager = (): Manager =>
  managers.find((each) => each === localStorage.getItem("manager")) ?? "pnpm";
const setManager = (manager: Manager) => {
  localStorage.setItem("manager", manager);
  for (const listener of listeners) {
    listener();
  }
};

/** A command of shadcn's, for each package manager. */
export function Install({ args }: { readonly args: string }) {
  const manager = useSyncExternalStore(subscribe, readManager, (): Manager => "pnpm");
  const command = `${MANAGERS[manager]} shadcn@latest ${args}`;
  return (
    <div className="min-w-0 rounded-lg border border-border">
      <div className="flex h-10 items-center gap-0.5 border-b border-border px-2">
        {managers.map((each) => (
          <Tab key={each} selected={each === manager} onSelect={() => setManager(each)}>
            {each}
          </Tab>
        ))}
        <CopyButton text={command} label="Copy command" className="ml-auto" />
      </div>
      <pre className="overflow-x-auto px-4 py-3 font-mono text-[12.5px]">
        <Highlight code={command} lang="shell" />
      </pre>
    </div>
  );
}
