// The demos, found by their file's name: an item with a file in `demos/` has a preview.
import type { ComponentType } from "react";

import { dependenciesOf, fileOf } from "@/registry/build";
import { items } from "@/registry/items";
import type { Item } from "@/registry/items";

/** An item's demos, by their captions. */
export type Demos = Readonly<Record<string, ComponentType>>;

const modules = import.meta.glob<Demos>("../demos/*.tsx", { eager: true, import: "default" });

// A block has no demo of its own: it is one. Its file exports the block alone.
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

export interface Entry {
  readonly item: Item;
  readonly demos: Demos | undefined;
}

export const entries: ReadonlyArray<Entry> = items.map((item) => ({
  item,
  demos:
    item.kind === "block"
      ? blocks[`../components/blocks/${item.name}.tsx`]
      : modules[`../demos/${item.name}.tsx`],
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
    ...(demos === undefined || item.kind === "block" ? [] : [`src/demos/${item.name}.tsx`]),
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
