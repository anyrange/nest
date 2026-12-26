import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Markdown } from "../src/components/nestcn/markdown.tsx";
import type { RenderLink } from "../src/components/nestcn/markdown.tsx";

const renderLink: RenderLink = ({ href, children }) =>
  href === "#t1" ? <b>{children}</b> : undefined;

describe("Markdown", () => {
  it("draws the links the host takes as its own, and leaves the others", () => {
    const markup = html(
      <Markdown renderLink={renderLink}>
        {"[ours](#t1) and [theirs](https://example.com)"}
      </Markdown>,
    );
    expect(markup).toContain("<b>ours</b>");
    expect(markup).toContain('href="https://example.com"');
  });
});
