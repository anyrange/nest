import { createFileRoute } from "@tanstack/react-router";

import { Blocks } from "../Pages";

export const Route = createFileRoute("/blocks")({
  head: () => ({ meta: [{ title: "Blocks - nestcn" }] }),
  component: Blocks,
});
