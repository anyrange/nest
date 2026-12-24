"use client";

// Another provider: what it is, then what it is called and how it runs. Two of a kind are two
// accounts, so a second one asks for a home of its own. With `onBrowse`, the agents of a registry
// are there under the kinds, to add as they are.
import { useEffect, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderForm } from "@/components/nestcn/provider-form";
import type { ProviderFormChanges } from "@/components/nestcn/provider-form";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { WorkingDots } from "@/components/nestcn/working";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ListedAgent, ProviderChanges, ProviderKind } from "@/lib/providers-page";

export interface NewProvider {
  /** Free, and what models are named by: `claude-work`. */
  readonly id: string;
  readonly settings: ProviderChanges & { readonly kind: string };
}

/** An id nobody has, of a kind and what a person calls it: `claude-work`, `claude-work-2`. */
export const providerId = (kind: string, label: string, taken: ReadonlyArray<string>): string => {
  const words = label
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  const base = (words === "" || words.startsWith(kind) ? words || kind : `${kind}-${words}`).slice(
    0,
    60,
  );
  let id = base;
  for (let count = 2; taken.includes(id); count += 1) {
    id = `${base}-${count}`;
  }
  return id;
};

const ROW =
  "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

/** The agents of a registry, with a search. It is read when it is first shown. */
function Registry({
  onBrowse,
  onPick,
}: {
  readonly onBrowse: () => Promise<ReadonlyArray<ListedAgent>>;
  readonly onPick: (agent: ListedAgent) => void;
}) {
  const [agents, setAgents] = useState<ReadonlyArray<ListedAgent>>();
  const [failure, setFailure] = useState<string>();
  const [query, setQuery] = useState("");
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const all = await onBrowse();
        if (current) {
          setAgents(all);
        }
      } catch (error) {
        if (current) {
          setFailure(error instanceof Error ? error.message : "The agents could not be read.");
        }
      }
    })();
    return () => {
      current = false;
    };
  }, [onBrowse]);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = agents?.filter(({ id, name, description = "" }) => {
    const text = `${id} ${name} ${description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return (
    <div data-slot="add-provider-registry" className="flex min-w-0 flex-col gap-2">
      <Input
        type="search"
        aria-label="Search agents"
        placeholder={agents === undefined ? "Search agents" : `Search ${agents.length} agents`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {failure === undefined ? null : (
        <p role="alert" className="text-sm text-destructive">
          {failure}
        </p>
      )}
      {agents === undefined && failure === undefined ? (
        <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
          <WorkingDots />
          Reading the agents there are
        </p>
      ) : null}
      {found === undefined ? null : (
        <ul className="-mx-1 flex h-64 min-w-0 flex-col overflow-y-auto overscroll-contain">
          {found.map((agent) => (
            <li key={agent.id}>
              <button
                type="button"
                disabled={agent.by === undefined}
                onClick={() => onPick(agent)}
                className={ROW}
              >
                <ProviderIcon of={agent.id} src={agent.icon} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{agent.name}</span>
                  {agent.description === undefined ? null : (
                    <span className="truncate text-xs text-muted-foreground">
                      {agent.description}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {agent.by === undefined ? "Not for this machine" : agent.version}
                </span>
              </button>
            </li>
          ))}
          {found.length === 0 ? (
            <li className="px-2 py-1.5 text-sm text-muted-foreground">
              No agent is called “{query.trim()}”.
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

export function AddProvider({
  kinds,
  taken,
  onAdd,
  onBrowse,
  onPick,
  children,
  ...props
}: Omit<ComponentProps<typeof Dialog>, "open" | "onOpenChange"> & {
  kinds: ReadonlyArray<ProviderKind>;
  /** The ids there are. */
  taken: ReadonlyArray<string>;
  onAdd: (provider: NewProvider) => void;
  /** Reads the agents of a registry, to add one of them as it is: `onPick` is given it. */
  onBrowse?: (() => Promise<ReadonlyArray<ListedAgent>>) | undefined;
  onPick?: ((agent: ListedAgent) => void) | undefined;
  /** The button that opens it. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<ProviderKind>();
  const change = (next: boolean) => {
    setOpen(next);
    if (next) {
      setPicked(undefined);
    }
  };
  const save = (kind: ProviderKind, { label, ...settings }: ProviderFormChanges) => {
    const name = label ?? kind.label;
    onAdd({
      id: providerId(kind.id, label ?? "", taken),
      settings: { ...settings, kind: kind.id, label: name },
    });
    setOpen(false);
  };
  return (
    <Dialog open={open} onOpenChange={change} {...props}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{picked === undefined ? "Add a provider" : picked.label}</DialogTitle>
          <DialogDescription>
            {picked === undefined
              ? "Another account of one you have, or a program of your own."
              : picked.fields.includes("home")
                ? "A home of its own keeps its account apart from the one you have."
                : "The program is started on the machine your agents run on."}
          </DialogDescription>
        </DialogHeader>
        {picked === undefined ? (
          <ul data-slot="add-provider-kinds" className="-mx-1 flex flex-col">
            {kinds.map((kind) => (
              <li key={kind.id}>
                <button type="button" onClick={() => setPicked(kind)} className={ROW}>
                  <ProviderIcon of={kind.id} />
                  {kind.label}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {picked === undefined && onBrowse !== undefined && onPick !== undefined ? (
          <Registry
            onBrowse={onBrowse}
            onPick={(agent) => {
              onPick(agent);
              setOpen(false);
            }}
          />
        ) : null}
        {picked === undefined ? null : (
          <ProviderForm.Root
            fields={picked.fields}
            required={picked.required}
            hints={{
              label: "Work",
              ...(picked.fields.includes("home") ? { home: `~/.${picked.id}-work` } : {}),
            }}
            onSave={(changes) => save(picked, changes)}
          >
            <ProviderForm.Fields className="sm:grid-cols-1" />
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" onClick={() => setPicked(undefined)}>
                Back
              </Button>
              <Button type="submit">Add</Button>
            </div>
          </ProviderForm.Root>
        )}
      </DialogContent>
    </Dialog>
  );
}
