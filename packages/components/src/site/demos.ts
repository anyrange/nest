// The demos, found by their file's name: an item with a file in `demos/` has a preview.
import type { ComponentType } from "react";

import { dependenciesOf, fileOf } from "@/registry/build";
import { items } from "@/registry/items";
import type { Item } from "@/registry/items";

/** An item's demos, by their captions. */
export type Demos = Readonly<Record<string, ComponentType>>;

const modules = import.meta.glob<Demos>("../demos/*.tsx", { eager: true, import: "default" });

// A block that takes no data is its own demo: its file exports the block alone.
const blocks = import.meta.glob<Readonly<Record<string, ComponentType>>>(
  "../components/blocks/*.tsx",
  { eager: true },
);

const sources = import.meta.glob<string>(
  [
    "../components/nestcn/*.tsx",
    "../components/blocks/*.tsx",
    "../lib/*.ts",
    "../hooks/*.ts",
    "../styles/agent.css",
    "../demos/*.tsx",
  ],
  { query: "?raw", import: "default" },
);

/** Whether an item is a block with its sample data in it, and so has no demo. */
export const isSample = ({ kind, name }: Item): boolean =>
  kind === "block" && modules[`../demos/${name}.tsx`] === undefined;

export interface Entry {
  readonly item: Item;
  readonly demos: Demos | undefined;
}

export const entries: ReadonlyArray<Entry> = items.map((item) => ({
  item,
  demos:
    modules[`../demos/${item.name}.tsx`] ??
    (item.kind === "block" ? blocks[`../components/blocks/${item.name}.tsx`] : undefined),
}));

export interface SourceFile {
  readonly name: string;
  readonly code: string;
}

const readSource = async (path: string): Promise<string> =>
  (await sources[path.replace("src/", "../")]?.()) ?? "";

/** The example and the files an install adds: the item's own first, then what it imports. */
export const readFiles = async ({ item, demos }: Entry): Promise<ReadonlyArray<SourceFile>> => {
  const own = fileOf(item);
  const code = await readSource(own);
  const needs = dependenciesOf(code).registry.flatMap((address) => {
    const needed = items.find((each) => `anyrange/nest/${each.name}` === address);
    return needed === undefined ? [] : [fileOf(needed)];
  });
  const paths = [
    ...(demos === undefined || isSample(item) ? [] : [`src/demos/${item.name}.tsx`]),
    own,
    ...needs.filter((path) => path !== own),
  ];
  return Promise.all(
    paths.map(async (path) => ({
      name: path.startsWith("src/demos/") ? "example.tsx" : path.slice(path.lastIndexOf("/") + 1),
      code: await readSource(path),
    })),
  );
};
