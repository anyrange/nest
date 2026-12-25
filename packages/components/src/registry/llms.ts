// What a coding agent is given: the list of items as `llms.txt`, and the prompt the site copies.
import { fileOf } from "./build.ts";
import { groups } from "./items.ts";
import type { Item } from "./items.ts";

const ADD = "npx shadcn@latest add anyrange/nest/<name>";

/** Where the list is read from: the repository, as that needs no site to be up. */
export const LLMS_URL =
  "https://raw.githubusercontent.com/anyrange/nest/main/packages/components/public/llms.txt";

export const INSTALL_PROMPT = `Use nestcn, a shadcn registry of agent UI components, in this project.

1. Read the list of components: ${LLMS_URL}
2. If the project has no components.json, run \`npx shadcn@latest init\`.
3. Pick the components that fit what this project shows, and tell me which before adding them.
4. Add each with \`${ADD}\`, then wire it to the project's own data. Read the props in the added file.
`;

/** Those that are not at the address of a component or a block say where they are. */
const lineOf = (item: Item) =>
  `- \`${item.name}\`: ${item.description}${
    item.kind === undefined || item.kind === "block" ? "" : ` Source: \`${fileOf(item)}\``
  }\n`;

export const llmsText = (all: ReadonlyArray<Item>): string =>
  `# nestcn

> shadcn registry of agent UI components. React 19, Tailwind 4, Radix or Base UI.

Add an item with \`${ADD}\`. It copies the source to \`components/nestcn\`, \`lib\` or \`hooks\` and
adds what it depends on. The project needs a \`components.json\` (\`npx shadcn@latest init\`).
An item under Blocks is a part of an app's window (a page, a panel, a dialog) and goes to \`components/blocks\`.
One with no example has sample data in it, to be replaced.
Components take plain props and depend on no agent framework.

- Source of a component: https://raw.githubusercontent.com/anyrange/nest/main/packages/components/src/components/nestcn/<name>.tsx
- Source of a block: https://raw.githubusercontent.com/anyrange/nest/main/packages/components/src/components/blocks/<name>.tsx
- Source of a helper, a hook or a set of tokens: https://raw.githubusercontent.com/anyrange/nest/main/packages/components/<path>, by the path beside it
- Example of a component: https://raw.githubusercontent.com/anyrange/nest/main/packages/components/src/demos/<name>.tsx
${groups
  .map(
    (group) =>
      `\n## ${group}\n\n${all
        .flatMap((item) => (item.group === group ? [lineOf(item)] : []))
        .join("")}`,
  )
  .join("")}`;
