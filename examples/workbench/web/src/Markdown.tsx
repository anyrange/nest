// Enough Markdown for an agent's reply, as React elements (no HTML is ever injected): paragraphs,
// headings, lists, fenced code, inline code, bold, italics and links.
import type { ReactNode } from "react";

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;

const inline = (text: string, key: string): Array<ReactNode> => {
  const out: Array<ReactNode> = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(INLINE)) {
    const at = match.index;
    if (at > last) {
      out.push(text.slice(last, at));
    }
    const token = match[0];
    const id = `${key}-${index++}`;
    if (match[1] !== undefined) {
      out.push(<code key={id}>{token.slice(1, -1)}</code>);
    } else if (match[2] !== undefined) {
      out.push(<b key={id}>{token.slice(2, -2)}</b>);
    } else if (match[3] !== undefined) {
      out.push(<em key={id}>{token.slice(1, -1)}</em>);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      out.push(
        <a key={id} href={match[5]} target="_blank" rel="noreferrer">
          {token.slice(1, token.indexOf("]"))}
        </a>,
      );
    }
    last = at + token.length;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
};

export const Markdown = ({ text, streaming }: { text: string; streaming?: boolean }) => {
  const blocks: Array<ReactNode> = [];
  const lines = text.split("\n");
  let index = 0;
  let paragraph: Array<string> = [];
  const flush = () => {
    if (paragraph.length > 0) {
      const key = `p${blocks.length}`;
      blocks.push(<p key={key}>{inline(paragraph.join(" "), key)}</p>);
      paragraph = [];
    }
  };
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.startsWith("```")) {
      flush();
      const code: Array<string> = [];
      index++;
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        code.push(lines[index] ?? "");
        index++;
      }
      index++;
      blocks.push(
        <pre key={`c${blocks.length}`} className="code">
          {code.join("\n")}
        </pre>,
      );
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading !== null) {
      flush();
      const key = `h${blocks.length}`;
      blocks.push(
        <p key={key} className="heading">
          {inline(heading[1] ?? "", key)}
        </p>,
      );
      index++;
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      flush();
      const ordered = /^\s*\d+\./.test(line);
      const items: Array<string> = [];
      while (index < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[index] ?? "")) {
        items.push((lines[index] ?? "").replace(/^\s*([-*]|\d+\.)\s+/, ""));
        index++;
      }
      const key = `l${blocks.length}`;
      const children = items.map((item, at) => <li key={at}>{inline(item, `${key}-${at}`)}</li>);
      blocks.push(ordered ? <ol key={key}>{children}</ol> : <ul key={key}>{children}</ul>);
      continue;
    }
    if (line.trim() === "") {
      flush();
    } else {
      paragraph.push(line);
    }
    index++;
  }
  flush();
  return <div className={`markdown${streaming === true ? " streaming" : ""}`}>{blocks}</div>;
};
