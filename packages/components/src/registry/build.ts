// `registry.json` and `agent.css` as text. Pure but for the reader it is given, so a test can
// hold the files in the repository to it.
import type { Item } from "./items.ts";
import { css, dark, light } from "./tokens.ts";

const OWNER = "anyrange/nest";

/** An item's file, from the package's root. */
export const fileOf = (item: Item): string => {
  switch (item.kind) {
    case "block":
      return `src/components/blocks/${item.name}.tsx`;
    case "tokens":
      return "src/styles/agent.css";
    case "lib":
      return `src/lib/${item.name}.ts`;
    case "hook":
      return `src/hooks/${item.name}.ts`;
    default:
      return `src/components/nestcn/${item.name}.tsx`;
  }
};

const targetOf = (item: Item) => {
  switch (item.kind) {
    case "block":
      return { type: "registry:component", target: `@components/blocks/${item.name}.tsx` };
    case "lib":
      return { type: "registry:lib", target: `@lib/${item.name}.ts` };
    case "hook":
      return { type: "registry:hook", target: `@hooks/${item.name}.ts` };
    default:
      return { type: "registry:component", target: `@components/nestcn/${item.name}.tsx` };
  }
};

// Up to the statement's end, so a `from` in a string or a comment is not one.
const IMPORT = /^(?:import|export)\s[^;"]*?from "([^"]+)"/gm;

/** Whether a file draws with a token shadcn's own theme does not have. */
const usesTokens = (source: string) =>
  /agent-(?:shimmer|pulse|reveal|rise|orbit|angle)|`th-|--series-/.test(source) ||
  Object.keys(light).some((token) =>
    new RegExp(`(?:-|--)${token}(?:-foreground)?(?![a-z-])`).test(source),
  );

/** What an item needs: npm packages, shadcn's components, and this registry's own items. */
export const dependenciesOf = (source: string) => {
  const packages = new Set<string>();
  const registry = new Set<string>();
  for (const [, from = ""] of source.matchAll(IMPORT)) {
    const local = /^@\/(?:components\/(ui|nestcn|blocks)|(lib|hooks))\/(.+)$/.exec(from);
    if (local !== null) {
      const [, folder, , name = ""] = local;
      if (folder === "ui") {
        registry.add(name);
      } else if (name !== "utils") {
        registry.add(`${OWNER}/${name}`);
      }
    } else if (from !== "react" && from !== "react-dom") {
      packages.add(
        from.startsWith("@") ? from.split("/").slice(0, 2).join("/") : (from.split("/")[0] ?? from),
      );
    }
  }
  if (usesTokens(source)) {
    registry.add(`${OWNER}/tokens`);
  }
  return { packages: [...packages].toSorted(), registry: [...registry].toSorted() };
};

const itemJson = (item: Item, read: (path: string) => string) => {
  const base = {
    name: item.name,
    title: item.title,
    description: item.description,
    categories: [item.group],
  };
  if (item.kind === "tokens") {
    return { ...base, type: "registry:style", cssVars: { light, dark }, css };
  }
  const path = fileOf(item);
  const { packages, registry } = dependenciesOf(read(path));
  const { type, target } = targetOf(item);
  return {
    ...base,
    type: item.kind === "block" ? "registry:block" : type,
    ...(packages.length === 0 ? {} : { dependencies: packages }),
    ...(registry.length === 0 ? {} : { registryDependencies: registry }),
    files: [{ path, type, target }],
  };
};

export const registryJson = (all: ReadonlyArray<Item>, read: (path: string) => string): string =>
  `${JSON.stringify(
    {
      $schema: "https://ui.shadcn.com/schema/registry.json",
      items: all.map((item) => itemJson(item, read)),
    },
    null,
    2,
  )}\n`;

type CssValue = string | { readonly [key: string]: CssValue };

const block = (rules: { readonly [key: string]: CssValue }, indent = ""): string =>
  Object.entries(rules)
    .map(([key, value]) =>
      typeof value === "string"
        ? `${indent}${key}: ${value};\n`
        : `${indent}${key} {\n${block(value, `${indent}  `)}${indent}}\n`,
    )
    .join(indent === "" ? "\n" : "");

const vars = (tokens: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(tokens).map(([name, value]) => [`--${name}`, value]));

export const tokensCss = (): string =>
  [
    "/* Written by `pnpm registry` from src/registry/tokens.ts. */\n",
    block({
      ":root": vars(light),
      ".dark": vars(dark),
      "@theme inline": Object.fromEntries(
        Object.keys(light).map((name) => [`--color-${name}`, `var(--${name})`]),
      ),
      ...css,
    }),
  ].join("\n");
