// Code with its syntax colored, by TanStack Highlight. It is synchronous, so a server render and
// a browser draw the same thing, and its colors are classes that follow the theme.
import { createHighlighter } from "@tanstack/highlight/core";
import { css } from "@tanstack/highlight/languages/css";
import { diff } from "@tanstack/highlight/languages/diff";
import { go } from "@tanstack/highlight/languages/go";
import { html } from "@tanstack/highlight/languages/html";
import { js } from "@tanstack/highlight/languages/js";
import { json } from "@tanstack/highlight/languages/json";
import { jsx } from "@tanstack/highlight/languages/jsx";
import { markdown } from "@tanstack/highlight/languages/markdown";
import { python } from "@tanstack/highlight/languages/python";
import { rust } from "@tanstack/highlight/languages/rust";
import { shell } from "@tanstack/highlight/languages/shell";
import { sql } from "@tanstack/highlight/languages/sql";
import { toml } from "@tanstack/highlight/languages/toml";
import { ts } from "@tanstack/highlight/languages/ts";
import { tsx } from "@tanstack/highlight/languages/tsx";
import { yaml } from "@tanstack/highlight/languages/yaml";
import { memo } from "react";
import type { ComponentProps } from "react";

/** Add a language here, and code in it is colored everywhere. */
export const highlighter = createHighlighter({
  languages: [
    css,
    diff,
    go,
    html,
    js,
    json,
    jsx,
    markdown,
    python,
    rust,
    shell,
    sql,
    toml,
    ts,
    tsx,
    yaml,
  ],
});

/** A file's language, by its name's ending; a language's own name or alias as it is. */
export const languageOf = (name: string | undefined): string | undefined =>
  name?.slice(name.lastIndexOf(".") + 1).toLowerCase();

/** `code` as a `<code>`. A language that is not registered is left plain. */
export const Highlight = memo(function Highlight({
  code,
  lang,
  ...props
}: Omit<ComponentProps<"code">, "children"> & {
  code: string;
  lang?: string | undefined;
}) {
  const { tokens } = highlighter.tokenize(code, lang === undefined ? {} : { lang });
  return (
    <code data-slot="highlight" {...props}>
      {tokens.map((token, index) =>
        token.className === undefined ? (
          token.value
        ) : (
          <span key={index} className={`th-${token.className}`}>
            {token.value}
          </span>
        ),
      )}
    </code>
  );
});
