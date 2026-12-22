import { createFileRoute, notFound } from "@tanstack/react-router";

import { items } from "@/registry/items";

import { entries } from "../../demos";
import { ItemPage } from "../../Pages";

export const Route = createFileRoute("/components/$name")({
  loader: ({ params }) => {
    const item = items.find(({ name }) => name === params.name);
    if (item === undefined) {
      // oxlint-disable-next-line typescript/only-throw-error -- how a loader says so to the router
      throw notFound();
    }
    return { title: item.title, description: item.description };
  },
  head: ({ loaderData }) => ({
    meta:
      loaderData === undefined
        ? []
        : [
            { title: `${loaderData.title} - nestcn` },
            { name: "description", content: loaderData.description },
          ],
  }),
  component: Page,
});

function Page() {
  const { name } = Route.useParams();
  const entry = entries.find(({ item }) => item.name === name);
  return entry === undefined ? null : <ItemPage key={name} entry={entry} />;
}
