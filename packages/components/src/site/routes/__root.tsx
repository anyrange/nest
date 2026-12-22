import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";

import { TooltipProvider } from "@/components/ui/tooltip";
import styles from "../../styles.css?url";

import { NotFound } from "../Pages";
import { Site } from "../Site";

// Before the first paint, so a dark page never flashes white.
// In a block, as the router runs it again when the page changes.
const theme = `{ const kept = localStorage.getItem("theme");
document.documentElement.classList.toggle("dark", kept ? kept === "dark" : matchMedia("(prefers-color-scheme: dark)").matches); }`;

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "nestcn" },
      { name: "description", content: "shadcn registry of agent UI components." },
    ],
    links: [
      { rel: "stylesheet", href: styles },
      { rel: "icon", type: "image/svg+xml", href: "/logo.svg" },
    ],
    scripts: [{ children: theme }],
  }),
  component: Root,
  notFoundComponent: NotFound,
});

function Root() {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <TooltipProvider>
          <Site>
            <Outlet />
          </Site>
        </TooltipProvider>
        <Scripts />
      </body>
    </html>
  );
}
