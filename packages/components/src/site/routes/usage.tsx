import { createFileRoute } from "@tanstack/react-router";

import { Usage } from "../Usage";

export const Route = createFileRoute("/usage")({
  head: () => ({ meta: [{ title: "Usage - nestcn" }] }),
  component: Usage,
});
