// Pictures of projects, for the demos.
import { createElement } from "react";

const picture = (letter: string, color: string) =>
  createElement(
    "span",
    {
      className: "grid size-4 place-items-center rounded-[5px] text-[9px] font-semibold text-white",
      style: { background: color },
    },
    letter,
  );

export const nest = picture("N", "#6a55f5");
export const web = picture("W", "#2f7d5b");
export const infra = picture("I", "#b4552d");
