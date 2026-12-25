import { Link } from "@tanstack/react-router";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { fileOf } from "@/registry/build";
import { groups, sectionOf } from "@/registry/items";
import { INSTALL_PROMPT } from "@/registry/llms";
import registry from "../../registry.json";

import { Install } from "./Code";
import { entries } from "./demos";
import type { Entry } from "./demos";
import { Example } from "./Example";
import { column, link, wide } from "./styles";

function CopyPrompt() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(INSTALL_PROMPT).then(() => setCopied(true));
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      <span aria-live="polite">{copied ? "Copied" : "Copy install prompt"}</span>
    </Button>
  );
}

export const NotFound = () => (
  <div className={column}>
    <p className="text-muted-foreground">Page not found.</p>
  </div>
);

/** Every block, one under the other. */
export const Blocks = () => (
  <div className={`${wide} gap-14`}>
    <header className="flex flex-col gap-1.5">
      <h1 className="text-xl font-semibold">Blocks</h1>
      <p className="text-muted-foreground">
        The parts an agent app is built from: pages, panels and dialogs.
      </p>
    </header>
    {entries.flatMap((entry) =>
      entry.item.kind === "block"
        ? [
            <article key={entry.item.name} className="flex min-w-0 flex-col gap-3">
              <div className="flex flex-col gap-0.5">
                <h2 className="font-medium">
                  <Link
                    to="/components/$name"
                    params={{ name: entry.item.name }}
                    className="hover:underline"
                  >
                    {entry.item.title}
                  </Link>
                </h2>
                <p className="text-[13px] text-muted-foreground">{entry.item.description}</p>
              </div>
              <Example entry={entry} />
            </article>,
          ]
        : [],
    )}
  </div>
);

/** Every component, one under the other. */
export function Index() {
  return (
    <div className={`${column} gap-12`}>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold">nestcn</h1>
        <p className="text-muted-foreground">shadcn registry of agent UI components.</p>
        <div className="mt-3 flex gap-2">
          <CopyPrompt />
          <Button asChild variant="secondary">
            <Link to="/usage">Learn more</Link>
          </Button>
        </div>
      </header>
      {groups.map((group) => {
        if (group === "Blocks") {
          return null;
        }
        const inGroup = entries.filter(
          ({ item }) => item.group === group && item.kind === undefined,
        );
        return (
          <section key={group} className="flex flex-col gap-10">
            <h2
              id={sectionOf(group)}
              className="scroll-mt-6 border-b border-border pb-2 text-base font-semibold"
            >
              {group}
            </h2>
            {inGroup.map((entry) => (
              <article
                key={entry.item.name}
                // What is off the screen is laid out when it is scrolled to.
                className="flex min-w-0 flex-col gap-3 [contain-intrinsic-size:auto_24rem] [content-visibility:auto]"
              >
                <div className="flex flex-col gap-0.5">
                  <h3 className="font-medium">
                    <Link
                      to="/components/$name"
                      params={{ name: entry.item.name }}
                      className="hover:underline"
                    >
                      {entry.item.title}
                    </Link>
                  </h3>
                  <p className="text-[13px] text-muted-foreground">{entry.item.description}</p>
                </div>
                <Example entry={entry} first />
              </article>
            ))}
          </section>
        );
      })}
    </div>
  );
}

export function ItemPage({ entry }: { readonly entry: Entry }) {
  const { item } = entry;
  const built = registry.items.find(({ name }) => name === item.name);
  const packages = built?.dependencies ?? [];
  const needs = built?.registryDependencies ?? [];
  return (
    <article
      className={`${item.kind === "block" || item.group === "Observability" ? wide : column} gap-8`}
    >
      <header className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold">{item.title}</h1>
        <p className="text-muted-foreground">{item.description}</p>
      </header>
      <Example entry={entry} />
      <section className="flex flex-col gap-3">
        <h2 className="font-medium">Installation</h2>
        <Install args={`add anyrange/nest/${item.name}`} />
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="font-medium">Details</h2>
        <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-y-2 font-mono text-[12.5px]">
          <dt className="font-sans text-[13px] text-muted-foreground">Source</dt>
          <dd>
            <a
              href={`https://github.com/anyrange/nest/blob/main/packages/components/${fileOf(item)}`}
              className={link}
            >
              {fileOf(item).replace("src/", "")}
            </a>
          </dd>
          {needs.length === 0 ? null : (
            <>
              <dt className="font-sans text-[13px] text-muted-foreground">Registry</dt>
              <dd className="flex flex-wrap gap-x-3 gap-y-1">
                {needs.map((address) => {
                  const name = address.replace("anyrange/nest/", "");
                  return name === address ? (
                    <a
                      key={address}
                      href={`https://ui.shadcn.com/docs/components/${name}`}
                      className={link}
                    >
                      {name}
                    </a>
                  ) : (
                    <Link key={address} to="/components/$name" params={{ name }} className={link}>
                      {name}
                    </Link>
                  );
                })}
              </dd>
            </>
          )}
          {packages.length === 0 ? null : (
            <>
              <dt className="font-sans text-[13px] text-muted-foreground">npm</dt>
              <dd className="flex flex-wrap gap-x-3 gap-y-1">
                {packages.map((name) => (
                  <a key={name} href={`https://www.npmjs.com/package/${name}`} className={link}>
                    {name}
                  </a>
                ))}
              </dd>
            </>
          )}
        </dl>
      </section>
    </article>
  );
}
