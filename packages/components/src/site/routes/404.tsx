import { createFileRoute } from "@tanstack/react-router";

import { NotFound } from "../Pages";

// Rendered to `404.html`, which the host serves for an address there is nothing at.
export const Route = createFileRoute("/404")({ component: NotFound });
