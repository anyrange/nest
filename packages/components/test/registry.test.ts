import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import {
  dependenciesOf,
  fileOf,
  HOMEPAGE,
  hostedFiles,
  registryJson,
  tokensCss,
} from "../src/registry/build.ts";
import { items } from "../src/registry/items.ts";
import { llmsText } from "../src/registry/llms.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const names = new Set(items.map(({ name }) => name));

describe("the registry", () => {
  it("is what its items and their imports come to", () => {
    expect(read("registry.json")).toBe(registryJson(items, read));
    expect(read("src/styles/agent.css")).toBe(tokensCss());
    expect(read("public/llms.txt")).toBe(llmsText(items));
  });

  it("lists every file there is, once, each with an example", () => {
    expect(names.size).toBe(items.length);
    const files = readdirSync(new URL("src/components/nestcn/", root));
    const components = items.filter(({ kind }) => kind === undefined);
    expect(components.map(({ name }) => `${name}.tsx`).toSorted()).toEqual(files.toSorted());
    const blocks = items.filter(({ kind }) => kind === "block");
    expect(blocks.map(({ name }) => `${name}.tsx`).toSorted()).toEqual(
      readdirSync(new URL("src/components/blocks/", root)).toSorted(),
    );
    for (const { name } of components) {
      expect(existsSync(new URL(`src/demos/${name}.tsx`, root)), `${name} has no demo`).toBe(true);
    }
  });

  // Good test. Caught: the registry listed packages that do not exist.
  it("names only items it has, and packages the workspace installs", () => {
    const {
      dependencies,
      devDependencies,
    }: Record<string, Record<string, string>> = JSON.parse(read("package.json"));
    const installed = new Set(Object.keys({ ...dependencies, ...devDependencies }));
    for (const item of items) {
      const needs = dependenciesOf(read(fileOf(item)));
      for (const address of needs.registry) {
        const name = address.replace("anyrange/nest/", "");
        const known =
          name === address
            ? existsSync(new URL(`src/components/ui/${name}.tsx`, root))
            : names.has(name);
        expect(known, `${item.name} needs ${address}`).toBe(true);
      }
      expect(needs.packages.filter((name) => !installed.has(name))).toEqual([]);
    }
  });

  it("is served whole by the site: an index with no content, and every item with its own", () => {
    const files = hostedFiles(items, read);
    const index = JSON.parse(files.get("registry.json") ?? "");
    const { name, homepage } = JSON.parse(read("../../registry.json"));
    expect({ name: index.name, homepage: index.homepage }).toEqual({ name, homepage });
    expect(homepage).toBe(HOMEPAGE);
    expect(files.get("registry.json")).not.toContain('"content"');
    expect([...files.keys()]).toEqual([
      "registry.json",
      ...items.map((item) => `${item.name}.json`),
    ]);
    for (const item of items) {
      const served: {
        readonly name: string;
        readonly files?: ReadonlyArray<{ readonly path: string; readonly content: string }>;
        readonly registryDependencies?: ReadonlyArray<string>;
      } = JSON.parse(files.get(`${item.name}.json`) ?? "");
      expect(served.name).toBe(item.name);
      for (const file of served.files ?? []) {
        expect(file.content).toBe(read(file.path));
      }
      for (const address of served.registryDependencies ?? []) {
        const [, own] = address.split(`${HOMEPAGE}/r/`);
        const known =
          own === undefined
            ? existsSync(new URL(`src/components/ui/${address}.tsx`, root))
            : files.has(own);
        expect(known, `${item.name} needs ${address}`).toBe(true);
      }
    }
  });

  it("adds the tokens to an item that draws with them, and to no other", () => {
    const tokens = "anyrange/nest/tokens";
    expect(dependenciesOf('className="bg-live"').registry).toEqual([tokens]);
    expect(dependenciesOf("className={`th-${kind}`}").registry).toEqual([
      "anyrange/nest/syntax-tokens",
    ]);
    expect(dependenciesOf('className="bg-series-2"').registry).toEqual([
      "anyrange/nest/series-tokens",
    ]);
    expect(
      dependenciesOf('<b aria-live="polite" className="bg-card alive" />; const live = 1').registry,
    ).toEqual([]);
  });
});
