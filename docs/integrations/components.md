# Components

nestcn ([site](https://nestcn.anyranges.workers.dev)) is a [shadcn registry](https://ui.shadcn.com/docs/registry) of agent UI components, in this
repository. An install copies the files into your project. They need React 19, Tailwind 4 and a
project set up with `npx shadcn@latest init`, on Radix or Base UI.

```sh
npx shadcn@latest add anyrange/nest/tool-call anyrange/nest/composer
npx shadcn@latest list anyrange/nest   # everything there is
```

For a coding agent, the items are listed in
[`llms.txt`](https://raw.githubusercontent.com/anyrange/nest/main/packages/components/public/llms.txt).

Files go to `components/nest/`, `lib/` and `hooks/`. The first install also adds CSS variables
(`--message`, `--live`, `--success`, `--warning`, `--merged`, `--series-*`, `--syntax-*`) and keyframes to your
stylesheet. Dark values go under `.dark`; if your dark theme uses another selector, move them there.

## With a Nest run

Every component takes plain props, so it works without Nest. `nest-run` is the exception: it
renders a `TimelineRun`, live or finished.

```sh
npx shadcn@latest add anyrange/nest/nest-run
```

```tsx
import { NestRun } from "@/components/nest/nest-run";

<NestRun
  run={run}
  handlers={{
    onAnswer: (request, answer) => client.answer(request, answer),
  }}
/>;
```

`run` is one of the runs of [`nest.threads.timeline(id)`](../guide/runs-and-threads.md), kept
current in the browser with `applyEvent` from `@anyrange/nest/schemas`. `client.answer` stands for
your own call to the server, where `nest.requests.answer(id, answer)` takes it.

## Syntax highlighting

`code-block`, `markdown` and `diff` highlight with
[TanStack Highlight](https://tanstack.com/highlight). The languages are listed in
`components/nest/highlight.tsx`; add or remove them there. Colors come from the `--syntax-*`
variables.
