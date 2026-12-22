// The colors and motion the components need beyond shadcn's own tokens. `pnpm registry` writes
// them to `styles/agent.css`, which the gallery loads, and into the three token items, which an
// install merges into the project's stylesheet. A project that already has one keeps its own.
export const light = {
  // A person's message, a step off the ground.
  message: "#f0effa",
  "message-foreground": "#17171c",
  // What is running right now, and nothing else.
  live: "#6a55f5",
  "live-foreground": "#5640e0",
  // Done, allowed, added.
  success: "#3f9a68",
  "success-foreground": "#2a7a4f",
  // What waits on a person or a clock.
  warning: "#d9860f",
  "warning-foreground": "#9a5600",
  // Merged, handed over.
  merged: "#8250df",
  // Code.
  "syntax-keyword": "#b3256b",
  "syntax-string": "#0a7a5c",
  "syntax-number": "#9a5600",
  "syntax-function": "#4b3fd1",
  "syntax-type": "#1d6fa8",
  "syntax-comment": "#7a7985",
  // Things told apart: agents, sources, kinds of span. In this order, which color-blind eyes can read.
  "series-1": "#257de0",
  "series-2": "#f47230",
  "series-3": "#00b894",
  "series-4": "#f2a600",
  "series-5": "#ee7fac",
  "series-6": "#008a17",
} as const;

export const dark = {
  message: "#2a2934",
  "message-foreground": "#ececf1",
  live: "#9384ff",
  "live-foreground": "#aca0ff",
  success: "#4fae7b",
  "success-foreground": "#6fca97",
  warning: "#e8a03f",
  "warning-foreground": "#efb563",
  merged: "#b9a6f5",
  "syntax-keyword": "#f08bb4",
  "syntax-string": "#7fd1a8",
  "syntax-number": "#efb563",
  "syntax-function": "#aca0ff",
  "syntax-type": "#7cc0ee",
  "syntax-comment": "#85848f",
  "series-1": "#338ced",
  "series-2": "#e76624",
  "series-3": "#00a888",
  "series-4": "#d28e05",
  "series-5": "#e24d8b",
  "series-6": "#0aac23",
} as const;

/** Keyframes and utilities, in the shape a registry item's `css` has. */
export const css = {
  "@keyframes agent-shimmer": {
    from: { "background-position": "120% 0" },
    to: { "background-position": "-20% 0" },
  },
  "@keyframes agent-pulse": {
    "0%, 100%": { opacity: "0.25" },
    "50%": { opacity: "1" },
  },
  "@keyframes agent-reveal": {
    from: { opacity: "0", filter: "blur(3px)" },
  },
  "@keyframes agent-rise": {
    from: { opacity: "0", transform: "translateY(4px)" },
  },
  "@keyframes agent-orbit": {
    to: { "--agent-angle": "360deg" },
  },
  "@property --agent-angle": {
    syntax: '"<angle>"',
    inherits: "false",
    "initial-value": "0deg",
  },
  ".th-keyword, .th-operator, .th-deleted": { color: "var(--syntax-keyword)" },
  ".th-string, .th-inserted, .th-code-inline": { color: "var(--syntax-string)" },
  ".th-number, .th-literal, .th-variable": { color: "var(--syntax-number)" },
  ".th-function, .th-command, .th-heading, .th-link": { color: "var(--syntax-function)" },
  ".th-type, .th-tag, .th-selector, .th-attr, .th-property": { color: "var(--syntax-type)" },
  ".th-comment, .th-meta": { color: "var(--syntax-comment)" },
  "@utility agent-shimmer": {
    color: "transparent",
    "background-clip": "text",
    "background-image":
      "linear-gradient(100deg, var(--muted-foreground) 38%, var(--foreground) 50%, var(--muted-foreground) 62%)",
    "background-size": "250% 100%",
    animation: "agent-shimmer 2.2s linear infinite",
    "@media (prefers-reduced-motion: reduce)": {
      animation: "none",
      "background-position": "50% 0",
    },
  },
} as const;

/** The item that brings a token, a class or a keyframe: a project gets only those it draws with. */
export const itemOfToken = (name: string): string =>
  /^(?:syntax-|\.th-)/.test(name)
    ? "syntax-tokens"
    : name.startsWith("series-")
      ? "series-tokens"
      : "tokens";
