// `registry.json` and `agent.css` as text. Pure but for the reader it is given, so a test can
// hold the files in the repository to it.
import type { Item } from "./items.ts";
import { css, dark, itemOfToken, light } from "./tokens.ts";

const OWNER = "anyrange/nest";

/** The site, which serves the registry under `/r/` beside the repository. */
export const HOMEPAGE = "https://nestcn.anyranges.workers.dev";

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

/** The items whose tokens a file draws with: those shadcn's own theme does not have. */
const tokensOf = (source: string): ReadonlyArray<string> => [
  ...(/agent-(?:shimmer|pulse|reveal|rise|orbit|angle)/.test(source) ? ["tokens"] : []),
  ...(source.includes("`th-") ? ["syntax-tokens"] : []),
  ...(source.includes("--series-") ? ["series-tokens"] : []),
  ...Object.keys(light).flatMap((token) =>
    new RegExp(`(?:-|--)${token}(?:-foreground)?(?![a-z-])`).test(source)
      ? [itemOfToken(token)]
      : [],
  ),
];

const only = <Value>(name: string, tokens: Readonly<Record<string, Value>>) =>
  Object.fromEntries(Object.entries(tokens).filter(([token]) => itemOfToken(token) === name));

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
  for (const name of tokensOf(source)) {
    registry.add(`${OWNER}/${name}`);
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
    const rules = only<unknown>(item.name, css);
    return {
      ...base,
      type: "registry:style",
      cssVars: { light: only(item.name, light), dark: only(item.name, dark) },
      ...(Object.keys(rules).length === 0 ? {} : { css: rules }),
    };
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

// An item of ours by its URL, so an install from the site stays on the site: a namespace would
// need the project to know it, and the repository may be ahead of what is deployed.
const hosted = (address: string) =>
  address.startsWith(`${OWNER}/`)
    ? `${HOMEPAGE}/r/${address.slice(OWNER.length + 1)}.json`
    : address;

const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The registry as the site serves it, by file name under `/r/`: `registry.json`, the index,
 * whose files have no content, and `<name>.json` for each item, whose files do.
 */
export const hostedFiles = (
  all: ReadonlyArray<Item>,
  read: (path: string) => string,
): ReadonlyMap<string, string> => {
  const entries = all.map((item) => {
    const json = itemJson(item, read);
    return "registryDependencies" in json && json.registryDependencies !== undefined
      ? { ...json, registryDependencies: json.registryDependencies.map(hosted) }
      : json;
  });
  const index = {
    $schema: "https://ui.shadcn.com/schema/registry.json",
    name: "nestcn",
    homepage: HOMEPAGE,
    items: entries,
  };
  return new Map([
    ["registry.json", text(index)],
    ...entries.map((entry): [string, string] => [
      `${entry.name}.json`,
      text({
        $schema: "https://ui.shadcn.com/schema/registry-item.json",
        ...entry,
        ...("files" in entry
          ? { files: entry.files.map((file) => ({ ...file, content: read(file.path) })) }
          : {}),
      }),
    ]),
  ]);
};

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
