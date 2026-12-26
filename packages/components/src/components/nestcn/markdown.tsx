"use client";

// What an agent says, as it says it. Blocks that arrive while it streams fade in where they
// land; what was there before them does not move or render again as a block of its own.
import { createContext, isValidElement, memo, use } from "react";
import type { ComponentProps, ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { CodeBlock } from "@/components/nestcn/code-block";
import { markdownBlocks } from "@/lib/markdown-blocks";
import { cn } from "@/lib/utils";

const textOf = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join("");
  }
  return isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : "";
};

const InLink = createContext(false);

/** What a link is drawn as in place of the usual one; nothing for one that stays as it is. */
export type RenderLink = (link: {
  readonly href: string;
  readonly children: ReactNode;
}) => ReactNode;

const LinkContext = createContext<RenderLink | undefined>(undefined);

/** An image as a link: loading it would tell its host who reads, at an address a model chose. */
function ImageLink({ src, alt }: { readonly src?: string | undefined; readonly alt: string }) {
  const name = alt === "" ? (src ?? "Image") : alt;
  // One inside a link is that link's text.
  return use(InLink) || src === undefined || src === "" ? name : <Link href={src}>{name}</Link>;
}

const Link = ({ children, ...props }: ComponentProps<"a">) => (
  <a
    target="_blank"
    rel="noreferrer"
    className="font-medium underline decoration-foreground/30 underline-offset-3 hover:decoration-foreground"
    {...props}
  >
    <InLink value>{children}</InLink>
  </a>
);

/** A link the text has, which the host may draw as its own. */
function TextLink({ children, ...props }: ComponentProps<"a">) {
  const render = use(LinkContext);
  const own = props.href === undefined ? undefined : render?.({ href: props.href, children });
  return own ?? <Link {...props}>{children}</Link>;
}

const components: Components = {
  pre: ({ children }) => {
    const language = isValidElement<{ className?: string }>(children)
      ? /language-(\S+)/.exec(children.props.className ?? "")?.[1]
      : undefined;
    return <CodeBlock name={language} code={textOf(children)} className="my-3" />;
  },
  code: ({ node: _node, className, ...props }) => (
    <code
      className={cn("rounded-[5px] bg-muted px-1 py-0.5 font-mono text-[0.88em]", className)}
      {...props}
    />
  ),
  a: ({ node: _node, ...props }) => <TextLink {...props} />,
  table: ({ node: _node, ...props }) => (
    <div className="my-3 overflow-x-auto">
      <table className="w-full border-collapse text-left text-[0.95em]" {...props} />
    </div>
  ),
  img: ({ src, alt }) => (
    <ImageLink src={typeof src === "string" ? src : undefined} alt={alt ?? ""} />
  ),
};

const withImages: Components = {
  ...components,
  img: ({ node: _node, alt, ...props }) => (
    <img alt={alt ?? ""} loading="lazy" className="my-3 max-w-full rounded-xl" {...props} />
  ),
};

const plugins = [remarkGfm];

const Block = memo(function Block({
  text,
  images,
}: {
  readonly text: string;
  readonly images: boolean;
}) {
  return (
    <ReactMarkdown remarkPlugins={plugins} components={images ? withImages : components}>
      {text}
    </ReactMarkdown>
  );
});

export const Markdown = memo(function Markdown({
  children,
  streaming = false,
  images = false,
  renderLink,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  children: string;
  /** Whether more of it is to come. */
  streaming?: boolean | undefined;
  /** Loads the images it names, from wherever they are. Without it they are links. */
  images?: boolean | undefined;
  /** Draws a link as the app's own, such as a `ThreadLink`. Give the same function each time. */
  renderLink?: RenderLink | undefined;
}) {
  return (
    <div
      data-slot="markdown"
      aria-busy={streaming}
      className={cn(
        "min-w-0 text-sm leading-relaxed break-words text-foreground",
        "[&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        "[&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1 [&_li]:pl-0.5 [&_li::marker]:text-muted-foreground",
        "[&_.contains-task-list]:list-none [&_.contains-task-list]:pl-0 [&_input]:mr-1.5",
        "[&_h1]:mt-6 [&_h1]:mb-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:font-semibold",
        "[&_strong]:font-semibold [&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3.5 [&_blockquote]:text-muted-foreground [&_hr]:my-5 [&_hr]:border-border",
        "[&_th]:border-b [&_th]:border-border [&_th]:py-1.5 [&_th]:pr-4 [&_th]:font-medium [&_td]:border-b [&_td]:border-border/60 [&_td]:py-1.5 [&_td]:pr-4 [&_td]:align-top",
        "[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[1em]",
        streaming && "[&>*]:animate-[agent-reveal_400ms_ease-out] motion-reduce:[&>*]:animate-none",
        className,
      )}
      {...props}
    >
      <LinkContext value={renderLink}>
        {/* A block keeps its place as the text grows, so its place is its key. */}
        {markdownBlocks(children).map((text, index) => (
          <Block key={index} text={text} images={images} />
        ))}
      </LinkContext>
    </div>
  );
});
