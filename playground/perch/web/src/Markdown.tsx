// An agent's message as Markdown (GitHub's flavour), with code blocks that copy.
import { Check, Copy } from "lucide-react";
import { memo, useState } from "react";
import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const textOf = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join("");
  }
  if (node !== null && typeof node === "object" && "props" in node) {
    const props: unknown = node.props;
    if (props !== null && typeof props === "object" && "children" in props) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a React element's children are ReactNode
      return textOf(props.children as ReactNode);
    }
  }
  return "";
};

const CopyButton = ({ text }: { readonly text: string }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-button copy"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
};

const components: Components = {
  pre: ({ children }) => (
    <pre>
      <CopyButton text={textOf(children).replace(/\n$/, "")} />
      {children}
    </pre>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        if (href !== undefined) {
          if (window.perch !== undefined) {
            void window.perch.openExternal(href);
          } else {
            window.open(href, "_blank", "noopener");
          }
        }
      }}
    >
      {children}
    </a>
  ),
};

export const Markdown = memo(function Markdown({ text }: { readonly text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
