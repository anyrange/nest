# nestcn

A shadcn registry of agent UI components: transcripts, tool calls, approvals, composers, diffs,
usage.

```sh
npx shadcn@latest add anyrange/nest/tool-call
```

Site: https://nestcn.anyranges.workers.dev. It is on its own: it needs no agent framework, and
Nest does not use or export it.

## Use

An install copies the files into your project. They need React 19, Tailwind 4 and a project set up
with `npx shadcn@latest init`, on Radix or Base UI.

```sh
npx shadcn@latest add anyrange/nest/tool-call anyrange/nest/composer
npx shadcn@latest list anyrange/nest   # everything there is
```

`anyrange/nest` is the GitHub repository the registry is read from. For a coding agent, the items
are listed in [`llms.txt`](https://raw.githubusercontent.com/anyrange/nest/main/packages/components/public/llms.txt).

The site serves the same registry at `https://nestcn.anyranges.workers.dev/r/{name}.json`, for a
project that prefers a namespace:

```sh
npx shadcn@latest registry add @nestcn=https://nestcn.anyranges.workers.dev/r/{name}.json
npx shadcn@latest add @nestcn/tool-call
```

Files go to `components/nestcn/`, `lib/` and `hooks/`. An install also adds the CSS variables it
draws with (`--message`, `--live`, `--success`, `--warning`, `--merged`; `--syntax-*` for code,
`--series-*` for charts) and keyframes to your stylesheet. Dark values go under `.dark`; if your dark theme uses another
selector, move them there.

`code-block`, `markdown` and `diff` highlight with
[TanStack Highlight](https://tanstack.com/highlight). The languages are listed in
`components/nestcn/highlight.tsx`; add or remove them there. Colors come from `--syntax-*`.

[Perch](../../playground/perch/web/src) is a whole app on these components. They are the thread:
what is said, done and asked, the composer, and the lists around it. A terminal, a file browser,
Git pages, a virtualized timeline and settings are the app's own.

## Develop

```sh
pnpm --filter @nest/components dev        # the site, on http://localhost:5199
pnpm --filter @nest/components run deploy # builds the site and deploys it with Alchemy
pnpm --filter @nest/components registry   # writes registry.json, agent.css and llms.txt
```

- `src/components/nestcn/`, `src/lib/`, `src/hooks/`: what an install copies, one file per item.
- `src/components/blocks/`: whole screens made of them with sample data, one export a file. They
  install to `components/blocks/`.
- `src/registry/items.ts`: each item's name, title, description and group.
- `src/registry/tokens.ts`: the colors and keyframes beyond shadcn's own.
- `src/demos/`: one file per component, its default export the examples by their captions.
- `src/components/ui/`: shadcn's own components, for the site. They are not in the registry.
- `src/site/`: the site, on TanStack Start. `build:site` renders every page to `dist/client`, for
  any static host. `src/site/routeTree.gen.ts` is written by its plugin.
- `scripts/hosted.ts`: the last step of `build:site`. It writes the registry the site serves to
  `dist/client/r`: `registry.json`, and a file for each item with its source in it.
- `alchemy.run.ts`: the deployment, on Cloudflare. CI deploys each push to `main` when the
  repository has the variable `CLOUDFLARE_ACCOUNT_ID` and the secret `CLOUDFLARE_API_TOKEN`. By
  hand, `run deploy` needs an Alchemy profile named `anyranges`; without the two above, run it
  after every merge that changes a component, or the served registry falls behind.
- `src/registry/llms.ts`: `public/llms.txt`, and the prompt the site copies.

## Add a component

1. Write `src/components/nestcn/<name>.tsx`. Import other items as `@/components/nestcn/...`,
   `@/lib/...` and `@/hooks/...`: the registry's dependencies are read from the imports.
2. Write `src/demos/<name>.tsx`.
3. Add it to `src/registry/items.ts`.
4. Run `pnpm --filter @nest/components registry`. A test fails while `registry.json` is behind.

A component takes plain props and knows no store, no client and no framework. It is for something an agent product has and shadcn does not: no buttons, no cards. Use shadcn's
color names and those in `tokens.ts`, write `asChild` only around an element (the shadcn CLI turns it into Base UI's `render`), and keep
`live` for what is running now. Text of two sizes on one line sits on one baseline (`items-baseline`, icons
`self-center`), and a row that can be opened has an `href` as well as a callback (`RowLink`).

A block is the same but for its place and `kind: "block"`, and needs no demo: it is its own.
