# nestcn

A shadcn registry of agent UI components: transcripts, tool calls, approvals, composers, diffs,
usage. Extracted from what Perch and other products on Nest kept writing twice.

```sh
npx shadcn@latest add anyrange/nest/tool-call
```

Site: https://nestcn.anyranges.workers.dev. [Using it in a project](../../docs/integrations/components.md).

## Develop

```sh
pnpm --filter @nest/components dev        # the site, on http://localhost:5199
pnpm --filter @nest/components run deploy # builds the site and deploys it with Alchemy
pnpm --filter @nest/components registry   # writes registry.json, agent.css and llms.txt
```

- `src/components/nest/`, `src/lib/`, `src/hooks/`: what an install copies, one file per item.
- `src/registry/items.ts`: each item's name, title, description and group.
- `src/registry/tokens.ts`: the colors and keyframes beyond shadcn's own.
- `src/demos/`: one file per component, its default export the examples by their captions.
- `src/components/ui/`: shadcn's own components, for the site. They are not in the registry.
- `src/site/`: the site, on TanStack Start. `build:site` renders every page to `dist/client`, for
  any static host. `src/site/routeTree.gen.ts` is written by its plugin.
- `alchemy.run.ts`: the deployment, on Cloudflare. It is run by hand, after a merge; it needs an
  Alchemy profile named `anyranges`.
- `src/registry/llms.ts`: `public/llms.txt`, and the prompt the site copies.

## Add a component

1. Write `src/components/nest/<name>.tsx`. Import other items as `@/components/nest/...`,
   `@/lib/...` and `@/hooks/...`: the registry's dependencies are read from the imports.
2. Write `src/demos/<name>.tsx`.
3. Add it to `src/registry/items.ts`.
4. Run `pnpm --filter @nest/components registry`. A test fails while `registry.json` is behind.

A component takes plain props and knows no store and no client; only `nest-run` imports Nest. It
is for something an agent product has and shadcn does not: no buttons, no cards. Use shadcn's
color names and those in `tokens.ts`, avoid `asChild` so it works on Radix and Base UI, and keep
`live` for what is running now.
