// How to install from the registry, for a person and for an agent.
import type { ReactNode } from "react";

import { CopyButton } from "@/components/nestcn/copy-button";
import { Highlight } from "@/components/nestcn/highlight";
import { INSTALL_PROMPT, LLMS_URL } from "@/registry/llms";

import { Install } from "./Code";
import { column, link } from "./styles";

const Section = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <section className="flex flex-col gap-3">
    <h2 className="border-b border-border pb-2 text-base font-semibold">{title}</h2>
    {children}
  </section>
);

const Mono = ({ children }: { readonly children: string }) => (
  <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[0.9em]">{children}</code>
);

function Block({ code, lang }: { readonly code: string; readonly lang: string }) {
  return (
    <div className="relative min-w-0 rounded-lg border border-border">
      <CopyButton text={code} label="Copy" className="absolute top-1.5 right-1.5" />
      <pre className="overflow-x-auto py-3 pr-12 pl-4 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap">
        <Highlight code={code} lang={lang} />
      </pre>
    </div>
  );
}

const EXAMPLE = `import { ToolCall } from "@/components/nestcn/tool-call";`;

export function Usage() {
  return (
    <article className={`${column} gap-10`}>
      <h1 className="text-xl font-semibold">Usage</h1>
      <Section title="Set up shadcn">
        <p className="text-muted-foreground">
          Skip this if the project has a <Mono>components.json</Mono>. React 19 and Tailwind 4 are
          required.
        </p>
        <Install args="init" />
      </Section>
      <Section title="Add a component">
        <Install args="add anyrange/nest/tool-call" />
        <p className="text-muted-foreground">
          Files are copied to <Mono>components/nestcn</Mono>, <Mono>lib</Mono> and{" "}
          <Mono>hooks</Mono>, with the npm packages and CSS variables they use. No{" "}
          <Mono>registries</Mono> entry is needed.
        </p>
        <Block code={EXAMPLE} lang="tsx" />
      </Section>
      <Section title="List everything">
        <Install args="list anyrange/nest" />
      </Section>
      <Section title="With an agent">
        <p className="text-muted-foreground">
          Paste this into a coding agent. The items are listed in{" "}
          <a href={LLMS_URL} className={link}>
            llms.txt
          </a>
          .
        </p>
        <Block code={INSTALL_PROMPT} lang="markdown" />
      </Section>
    </article>
  );
}
