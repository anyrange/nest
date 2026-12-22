"use client";

// The settings page for the machines an app can work on: as a map or a list, with a search.
import { PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps } from "react";

import { EnvironmentList, EnvironmentMap } from "@/components/nestcn/environment-map";
import type { Environment, LinkedMachine } from "@/components/nestcn/environment-map";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/agent-format";
import { cn } from "@/lib/utils";

const sampleEnvironments: ReadonlyArray<Environment> = [
  {
    id: "cloud",
    name: "cloud-runner",
    kind: "cloud",
    state: "connecting",
    detail: "Reconnecting",
    routes: [{ name: "Public", state: "offline" }],
  },
  {
    id: "studio",
    name: "studio",
    kind: "laptop",
    state: "connected",
    routes: [
      { name: "LAN", state: "standby" },
      { name: "Tailscale", state: "in-use" },
    ],
    links: [{ to: "mini", access: "Full access" }],
  },
  {
    id: "build",
    name: "build-box",
    kind: "server",
    state: "connected",
    routes: [{ name: "SSH", state: "in-use" }],
    links: [{ to: "mini", access: "Read only" }],
  },
];

const sampleMachines: ReadonlyArray<LinkedMachine> = [
  { id: "mini", name: "mac-mini", kind: "desktop" },
];

const views = ["Map", "List"] as const;

export function Environments({
  environments = sampleEnvironments,
  machines = sampleMachines,
  onAdd,
  onLink,
  className,
  ...props
}: Omit<ComponentProps<"section">, "children"> & {
  environments?: ReadonlyArray<Environment> | undefined;
  machines?: ReadonlyArray<LinkedMachine> | undefined;
  onAdd?: (() => void) | undefined;
  onLink?: ((environment: Environment) => void) | undefined;
}) {
  const [view, setView] = useState<(typeof views)[number]>("Map");
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<string>();
  const found =
    query.trim() === ""
      ? undefined
      : [...environments, ...machines].find(({ name }) =>
          name.toLowerCase().includes(query.trim().toLowerCase()),
        )?.id;
  const selectedId = found ?? chosen;
  const select = (id: string) => setChosen(id === chosen ? undefined : id);
  const links = environments.reduce((sum, each) => sum + (each.links?.length ?? 0), 0);
  const troubled = environments.filter(({ state }) => state !== "connected").length;
  return (
    <section
      data-slot="environments"
      className={cn("flex min-w-0 flex-col gap-4", className)}
      {...props}
    >
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="font-medium">Environments</h2>
        <div className="flex rounded-lg bg-muted p-0.5">
          {views.map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={each === view}
              onClick={() => setView(each)}
              className="h-6 rounded-md px-2.5 text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/70 aria-pressed:bg-background aria-pressed:text-foreground"
            >
              {each}
            </button>
          ))}
        </div>
        <label className="ml-auto flex h-8 min-w-0 items-center gap-2 rounded-lg border border-input px-2.5 text-[13px] focus-within:ring-2 focus-within:ring-ring/70">
          <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="search"
            aria-label="Find a machine"
            placeholder="Find a machine"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="w-32 min-w-0 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </label>
        <Button size="sm" variant="outline" onClick={onAdd}>
          <PlusIcon />
          Add
        </Button>
      </header>
      {view === "Map" ? (
        <EnvironmentMap
          environments={environments}
          machines={machines}
          selectedId={selectedId}
          onSelect={select}
          onLink={onLink}
        />
      ) : (
        <EnvironmentList
          environments={environments}
          machines={machines}
          selectedId={selectedId}
          onSelect={select}
        />
      )}
      <p className="flex gap-3 text-[13px]">
        {plural(environments.length + machines.length, "machine")}, {plural(links, "link")}
        {troubled === 0 ? null : (
          <span className="text-muted-foreground">
            {troubled} {troubled === 1 ? "needs" : "need"} attention
          </span>
        )}
      </p>
    </section>
  );
}
