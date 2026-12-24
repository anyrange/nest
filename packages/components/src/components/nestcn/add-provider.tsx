"use client";

// Another provider: what it is, then what it is called and how it runs. Two of a kind are two
// accounts, so a second one asks for a home of its own.
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { ProviderForm } from "@/components/nestcn/provider-form";
import type { ProviderFormChanges } from "@/components/nestcn/provider-form";
import { ProviderIcon } from "@/components/nestcn/provider-icon";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ProviderChanges, ProviderKind } from "@/lib/providers-page";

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

export function AddProvider({
  kinds,
  taken,
  onAdd,
  children,
  ...props
}: Omit<ComponentProps<typeof Dialog>, "open" | "onOpenChange"> & {
  kinds: ReadonlyArray<ProviderKind>;
  /** The ids there are. */
  taken: ReadonlyArray<string>;
  onAdd: (provider: NewProvider) => void;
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
                <button
                  type="button"
                  onClick={() => setPicked(kind)}
                  className="flex h-10 w-full items-center gap-2.5 rounded-lg px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ProviderIcon of={kind.id} />
                  {kind.label}
                </button>
              </li>
            ))}
          </ul>
        ) : (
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
