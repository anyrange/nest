import "./viewer.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import { keepToken, keptToken, takeToken } from "./token.ts";
import type { Page } from "./token.ts";

// The server of the page passes on what it asks of the Nest, from beside the page.
const nest = new URL(".", document.baseURI);
nest.search = "";
nest.hash = "";

const storage = (): Page["storage"] => {
  try {
    return window.sessionStorage;
  } catch {
    // A browser that keeps nothing for a page: its token lasts as long as it is open.
    return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  }
};

const page: Page = {
  location: window.location,
  history: window.history,
  storage: storage(),
  nest: nest.href,
};

// Before anything else runs: the token is not to stay in the address.
const token = takeToken(page) ?? keptToken(page);

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const paint = () => document.documentElement.classList.toggle("dark", dark.matches);
paint();
dark.addEventListener("change", paint);

const root = document.querySelector("#root");
if (root !== null) {
  createRoot(root).render(
    <StrictMode>
      <App
        nest={nest}
        initialToken={token}
        takeToken={() => takeToken(page)}
        keepToken={(next) => keepToken(page, next)}
      />
    </StrictMode>,
  );
}
