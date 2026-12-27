// What the registry offers. An item is a file of `components/nestcn/`, `lib/` or `hooks/` under its
// name; `scripts/registry.ts` reads what it imports and writes `registry.json` from this list.
export const groups = [
  "Blocks",
  "Conversation",
  "Work",
  "Requests",
  "Composer",
  "Agents",
  "Review",
  "Usage",
  "Observability",
  "Loading",
  "Experimental",
  "Foundations",
] as const;
export type Group = (typeof groups)[number];

/** Where a group is on the site's page of them all: `/#<this>`. */
export const sectionOf = (group: Group): string => group.toLowerCase();

export interface Item {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly group: Group;
  /** What it is, when it is not a component. A block is a part of an app's window, made of them. */
  readonly kind?: "block" | "lib" | "hook" | "tokens";
}

export const items: ReadonlyArray<Item> = [
  {
    name: "agent-workspace",
    title: "Agent workspace",
    description:
      "A coding agent's window: thread sidebar, open thread, and a panel of changes and subagents.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "agent-chat",
    title: "Agent chat",
    description:
      "A thread with tool calls, a diff, an approval, a queue, and a composer with model and access.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "thread-sidebar",
    title: "Thread sidebar",
    description:
      "Threads that wait as cards and the rest by project, with search and hover details.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "environments",
    title: "Environments",
    description: "Environments as a map or a list, with search and a summary.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "usage-page",
    title: "Usage page",
    description:
      "Usage dashboard: cost and tokens by day, provider and model, and plan limits with a forecast.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "providers-settings",
    title: "Providers settings",
    description:
      "Settings page of an app's agent providers: default models, accounts, sign-in, installs, commands and variables.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "add-provider",
    title: "Add provider",
    description:
      "Dialog that adds a provider in three steps: its kind or an agent of a registry, its name, id and color, then its settings.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "agent-lineage",
    title: "Agent lineage",
    description: "Panel of a thread's parents and nested subagents, with live status and stop.",
    group: "Blocks",
    kind: "block",
  },
  {
    name: "message",
    title: "Message",
    description:
      "User message bubble with attachments and clamping, and messages from other threads.",
    group: "Conversation",
  },
  {
    name: "markdown",
    title: "Markdown",
    description: "Markdown for streamed agent output. GFM, tables, highlighted code fences.",
    group: "Conversation",
  },
  {
    name: "thread-link",
    title: "Thread link",
    description: "Inline link to another thread with its agent's icon and status.",
    group: "Conversation",
  },
  {
    name: "timeline-divider",
    title: "Timeline divider",
    description: "Divider rows for model switches, context compaction, and checkpoints.",
    group: "Conversation",
  },
  {
    name: "run-footer",
    title: "Run footer",
    description:
      "Model, effort, duration, tokens, and cost of a finished run, with an action slot.",
    group: "Conversation",
  },
  {
    name: "notice",
    title: "Notice",
    description:
      "Inline note, warning, or error with actions, and a rate-limit pause with a countdown.",
    group: "Conversation",
  },
  {
    name: "conversation",
    title: "Conversation",
    description:
      "Scroll container that sticks to the bottom and shows a jump button when scrolled up.",
    group: "Conversation",
  },
  {
    name: "transcript-minimap",
    title: "Transcript minimap",
    description:
      "Message markers for a long thread, with previews on hover and the current position.",
    group: "Conversation",
  },
  {
    name: "version-switcher",
    title: "Version switcher",
    description: "Previous and next controls for multiple responses to one message.",
    group: "Conversation",
  },
  {
    name: "suggestions",
    title: "Suggestions",
    description: "Prompt suggestions as rows or chips.",
    group: "Conversation",
  },
  {
    name: "activity",
    title: "Activity",
    description: "Groups consecutive tool calls into one summary line that expands to the calls.",
    group: "Work",
  },
  {
    name: "tool-call",
    title: "Tool call",
    description: "Single tool call: kind, target, status, duration, and an expandable body.",
    group: "Work",
  },
  {
    name: "reasoning",
    title: "Reasoning",
    description: "Model reasoning. Shows the last lines while streaming, collapses when done.",
    group: "Work",
  },
  {
    name: "plan",
    title: "Plan",
    description: "Agent to-do list with step status, and a proposed plan document with actions.",
    group: "Work",
  },
  {
    name: "subagent",
    title: "Subagents",
    description:
      "Subagent rows with status and last activity, flat, nested, or grouped, and a row for when one ends.",
    group: "Work",
  },
  {
    name: "terminal",
    title: "Terminal",
    description: "Command output with ANSI colors, exit code, and tail truncation.",
    group: "Work",
  },
  {
    name: "steps",
    title: "Steps",
    description: "Vertical step list with status and duration, for setup and pipelines.",
    group: "Work",
  },
  {
    name: "trace",
    title: "Trace",
    description: "Waterfall of spans with timing bars.",
    group: "Work",
  },
  {
    name: "data-view",
    title: "Data view",
    description: "Expandable tree for JSON values such as tool input and output.",
    group: "Work",
  },
  {
    name: "approval",
    title: "Approval",
    description:
      "Permission request with allow once, always allow, and reject, and a one-line outcome.",
    group: "Requests",
  },
  {
    name: "question",
    title: "Question",
    description:
      "Questions from the agent: single choice, multiple choice, or free text, with number key shortcuts.",
    group: "Requests",
  },
  {
    name: "secret-request",
    title: "Secret request",
    description: "Form for credentials the agent must not read.",
    group: "Requests",
  },
  {
    name: "composer",
    title: "Composer",
    description:
      "Prompt input with autosize, file paste and drop, @ and / menus, and send, queue, and stop.",
    group: "Composer",
  },
  {
    name: "model-picker",
    title: "Model picker",
    description:
      "Model select with providers, search, favorites, and reasoning effort. Full keyboard support.",
    group: "Composer",
  },
  {
    name: "model-presets",
    title: "Model presets",
    description: "One list for model and effort: Instant, Medium, High, Pro.",
    group: "Composer",
  },
  {
    name: "model-scorecards",
    title: "Model scorecards",
    description:
      "Model list with a card of intelligence, speed, cost, and context for the highlighted one.",
    group: "Composer",
  },
  {
    name: "model-options",
    title: "Model options",
    description: "Model list with an Auto switch and per-model settings: effort, context, toggles.",
    group: "Composer",
  },
  {
    name: "model-slider",
    title: "Model slider",
    description: "Slider from fastest to smartest across models and efforts.",
    group: "Composer",
  },
  {
    name: "effort",
    title: "Effort",
    description: "Slider for reasoning effort levels.",
    group: "Composer",
  },
  {
    name: "access-picker",
    title: "Access picker",
    description: "Select for agent permission level: read only, ask, edit workspace, full access.",
    group: "Composer",
  },
  {
    name: "attachments",
    title: "Attachments",
    description: "Image thumbnails with a viewer, and file and thread chips with upload state.",
    group: "Composer",
  },
  {
    name: "queue",
    title: "Queue",
    description: "Queued messages above the composer. Send now, edit, or remove.",
    group: "Composer",
  },
  {
    name: "voice-input",
    title: "Voice input",
    description: "Dictation control with a live waveform and timer.",
    group: "Composer",
  },
  {
    name: "provider-icon",
    title: "Provider icon",
    description: "Provider logo for a harness or model ID, with an optional agent status dot.",
    group: "Agents",
  },
  {
    name: "thread-list",
    title: "Thread list",
    description:
      "Sidebar threads as rows or single lines, by project or in groups, with status marks and actions.",
    group: "Agents",
  },
  {
    name: "thread-card",
    title: "Thread card",
    description:
      "Sidebar card of a thread: project, title, environment, agent, pull requests, and actions on hover.",
    group: "Agents",
  },
  {
    name: "thread-preview",
    title: "Thread preview",
    description:
      "Hover card beside a thread row with its project, environment, branch, model, and pull request.",
    group: "Agents",
  },
  {
    name: "environment-map",
    title: "Environment map",
    description:
      "Map of the environments an app runs agents in, with routes, link state, and zoom. Also as a list.",
    group: "Agents",
  },
  {
    name: "agent-grid",
    title: "Agent grid",
    description: "Grid of agent cards with status, recent log lines, tokens, and elapsed time.",
    group: "Agents",
  },
  {
    name: "provider-row",
    title: "Provider row",
    description:
      "Provider row with version, account or status, a switch, and a way to open it. Made of slots.",
    group: "Agents",
  },
  {
    name: "provider-sign-in",
    title: "Provider sign-in",
    description:
      "Sign-in steps for a provider: a page to open, a code to bring back, a device code, or a key.",
    group: "Agents",
  },
  {
    name: "provider-models",
    title: "Provider models",
    description:
      "A provider's models with search, visibility, favorites, order, context size, and ones added by id.",
    group: "Agents",
  },
  {
    name: "provider-form",
    title: "Provider form",
    description:
      "Form for how a provider runs, in its own words: name, command, arguments, homes, and sign-in method.",
    group: "Agents",
  },
  {
    name: "accent-color",
    title: "Accent color",
    description: "Button and popover that pick a color: eight swatches, or any by its hex.",
    group: "Agents",
  },
  {
    name: "env-editor",
    title: "Environment editor",
    description: "Editor of environment variables. Secrets are given once and never shown.",
    group: "Agents",
  },
  {
    name: "model-lineup",
    title: "Model lineup",
    description: "Providers in order, each with the model picked for it. Drag or arrow keys.",
    group: "Agents",
  },
  {
    name: "mcp-server",
    title: "MCP server",
    description: "MCP server row with connection state and a toggle per tool.",
    group: "Agents",
  },
  {
    name: "diff-lines",
    title: "Diff lines",
    description: "Diff lines and stats without a syntax highlighter, with marked lines.",
    group: "Review",
  },
  {
    name: "diff",
    title: "Diff",
    description:
      "Unified diffs from a patch or before/after text, with highlighting, stats, and a changed files list.",
    group: "Review",
  },
  {
    name: "finding",
    title: "Finding",
    description: "Code review finding with severity, location, diff, actions, and outcome.",
    group: "Review",
  },
  {
    name: "citation",
    title: "Citation",
    description: "Inline numbered citation with a source popover, and a sources list.",
    group: "Review",
  },
  {
    name: "pull-request",
    title: "Pull request",
    description: "Pull request card with checks and review state, and a compact chip.",
    group: "Review",
  },
  {
    name: "pull-request-stack",
    title: "Pull request stack",
    description:
      "Count of a thread's pull requests that lists them on hover, with state and checks.",
    group: "Review",
  },
  {
    name: "context-meter",
    title: "Context meter",
    description: "Context window usage as a ring, with a breakdown popover.",
    group: "Usage",
  },
  {
    name: "usage-gauge",
    title: "Usage gauge",
    description: "Ring with an arc per plan limit, a hover label, and a popover of all limits.",
    group: "Usage",
  },
  {
    name: "usage-tiles",
    title: "Usage tiles",
    description: "Collapsible provider row that opens to a tile per limit, with pace notches.",
    group: "Usage",
  },
  {
    name: "usage-limits",
    title: "Usage limits",
    description: "Plan limit bars with percent left, a pace marker, and reset time.",
    group: "Usage",
  },
  {
    name: "usage-breakdown",
    title: "Usage breakdown",
    description: "Table of tokens and cost by model, agent, or project.",
    group: "Usage",
  },
  {
    name: "usage-chart",
    title: "Usage chart",
    description: "Stacked bars by day, as amounts or as shares of each day.",
    group: "Usage",
  },
  {
    name: "usage-split",
    title: "Usage split",
    description: "One bar of a total's parts, with a legend of amounts.",
    group: "Usage",
  },
  {
    name: "usage-forecast",
    title: "Usage forecast",
    description: "Where a plan limit ends up at its average pace, and when it runs out.",
    group: "Usage",
  },
  {
    name: "activity-grid",
    title: "Activity grid",
    description: "Contribution-style heatmap of daily counts.",
    group: "Usage",
  },
  {
    name: "trace-waterfall",
    title: "Trace waterfall",
    description:
      "Span tree beside a time axis. Shortens waits, folds, moves by keyboard, and draws only the rows in view.",
    group: "Observability",
  },
  {
    name: "span-details",
    title: "Span details",
    description: "Error with stack, tokens, cost, attributes, events, and links of one span.",
    group: "Observability",
  },
  {
    name: "span-explorer",
    title: "Span explorer",
    description: "Table of spans with search, filters by attribute value, and load more.",
    group: "Observability",
  },
  {
    name: "latency-heatmap",
    title: "Latency heatmap",
    description:
      "Durations over time on a log scale, with percentiles, errors, and an area to select.",
    group: "Observability",
  },
  {
    name: "outliers",
    title: "Outliers",
    description: "Attribute values that set selected spans apart, as paired bars of both shares.",
    group: "Observability",
  },
  {
    name: "issues-list",
    title: "Issues list",
    description: "Grouped errors with counts, users, trend, and resolve, reopen, and ignore.",
    group: "Observability",
  },
  {
    name: "log-explorer",
    title: "Log explorer",
    description: "Logs by severity with search, expandable attributes, and a link to the trace.",
    group: "Observability",
  },
  {
    name: "live-tail",
    title: "Live tail",
    description: "Stream of logs, spans, and issues that follows the end and pauses on scroll.",
    group: "Observability",
  },
  {
    name: "service-map",
    title: "Service map",
    description: "Layered graph of services, models, and tools with calls, errors, and latency.",
    group: "Observability",
  },
  {
    name: "working",
    title: "Working",
    description: "Running indicator with shimmer text, animated dots, and an elapsed timer.",
    group: "Loading",
  },
  {
    name: "dot-matrix",
    title: "Dot matrix",
    description:
      "5x5 dot loader with six animations: thinking, searching, reading, writing, running, waiting. CSS only.",
    group: "Loading",
  },
  {
    name: "streaming-text",
    title: "Streaming text",
    description:
      "Smooths chunked model output into an even text stream. Includes the useSmoothText hook.",
    group: "Loading",
  },
  {
    name: "agent-avatar",
    title: "Agent avatar",
    description: "Deterministic pixel avatar generated from a name.",
    group: "Loading",
  },
  {
    name: "live-border",
    title: "Live border",
    description: "Animated gradient border for active elements.",
    group: "Loading",
  },
  {
    name: "code-block",
    title: "Code block",
    description: "Highlighted code with a file name, copy button, and folding for long files.",
    group: "Foundations",
  },
  {
    name: "redacted-text",
    title: "Redacted text",
    description:
      "Text blurred until it is pressed, such as an email. Hidden, it is not in the page.",
    group: "Foundations",
  },
  {
    name: "copy-button",
    title: "Copy button",
    description: "Icon button that copies text and confirms.",
    group: "Foundations",
  },
  {
    name: "patch",
    title: "Patch",
    description: "Parses git patches and computes line diffs.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "markdown-blocks",
    title: "Markdown blocks",
    description: "Splits growing Markdown into blocks that parse apart.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "ansi",
    title: "ANSI",
    description: "Parses ANSI escape sequences into styled spans.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "use-microphone",
    title: "useMicrophone",
    description: "Microphone stream and input level while enabled.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "fold",
    title: "Fold",
    description: "Animated collapsible used by the other components.",
    group: "Foundations",
  },
  {
    name: "row-link",
    title: "Row link",
    description: "List row that is a link when it has an address and a button when not.",
    group: "Foundations",
  },
  {
    name: "scroll-box",
    title: "Scroll box",
    description: "Scroll area that fades at an edge with more content.",
    group: "Foundations",
  },
  {
    name: "reorder-grip",
    title: "Reorder grip",
    description: "Handle that moves a row of a list, by dragging or arrow keys.",
    group: "Foundations",
  },
  {
    name: "use-reorder",
    title: "useReorder",
    description: "List order set by dragging a handle or with arrow keys.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "providers-page",
    title: "Providers page",
    description:
      "Types of a providers settings page and its changes as plain data, with an optimistic reducer.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "shell-args",
    title: "Shell args",
    description: "Splits a line into a command's arguments, and joins them back.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "agent-format",
    title: "Agent format",
    description: "Formatters for durations, relative time, tokens, and cost.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "use-now",
    title: "useNow",
    description: "Current time on an interval.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "span-icon",
    title: "Span icon",
    description: "Icon, color, and label for a kind of span: run, model, tool, step, wait, other.",
    group: "Foundations",
  },
  {
    name: "list-state",
    title: "List state",
    description: "Loading, error, empty, and load more under a list.",
    group: "Foundations",
  },
  {
    name: "telemetry",
    title: "Telemetry",
    description: "Types of spans and logs, and helpers for nanosecond times and kinds of span.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "trace-layout",
    title: "Trace layout",
    description: "Span tree from a flat list, and a time axis that shortens idle stretches.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "use-tail",
    title: "useTail",
    description: "The last rows of a stream, bounded, gathered between draws, and paused.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "use-size",
    title: "useSize",
    description: "Inner size of an element.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "use-visible-rows",
    title: "useVisibleRows",
    description: "Range of equal-height rows a scroller shows.",
    group: "Foundations",
    kind: "hook",
  },
  {
    name: "tokens",
    title: "Tokens",
    description: "CSS variables for messages and states, and the keyframes the components use.",
    group: "Foundations",
    kind: "tokens",
  },
  {
    name: "syntax-tokens",
    title: "Syntax tokens",
    description: "CSS variables and classes for highlighted code.",
    group: "Foundations",
    kind: "tokens",
  },
  {
    name: "series-tokens",
    title: "Series tokens",
    description: "CSS variables for six colors that tell things apart.",
    group: "Foundations",
    kind: "tokens",
  },
  {
    name: "highlight",
    title: "Highlight",
    description:
      "Syntax-highlighted code with TanStack Highlight. Synchronous, SSR-safe, themed with CSS classes.",
    group: "Foundations",
  },
  {
    name: "agent-tree",
    title: "Agent tree",
    description:
      "An agent and the agents it started, as cards joined by connectors. Branches collapse.",
    group: "Experimental",
  },
  {
    name: "agent-timeline",
    title: "Agent timeline",
    description: "Lanes of parallel agents on one clock, with handoffs, a scrubber, and playback.",
    group: "Experimental",
  },
  {
    name: "context-map",
    title: "Context map",
    description: "Treemap of a context window by tokens, with the free space.",
    group: "Experimental",
  },
  {
    name: "context-bar",
    title: "Context bar",
    description:
      "Segmented context window by source, with the compaction threshold and pinned sources.",
    group: "Experimental",
  },
  {
    name: "series",
    title: "Series",
    description: "Categorical colors in a fixed, color-blind-safe order.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "usage",
    title: "Usage",
    description:
      "Sums of usage by day, provider and model, provider colors, and a limit's forecast.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "context-layout",
    title: "Context layout",
    description: "Squarified treemap and proportional cell allocation.",
    group: "Foundations",
    kind: "lib",
  },
  {
    name: "environment-icon",
    title: "Environment icon",
    description: "Icon for a laptop, desktop, server, cloud environment, browser, or app.",
    group: "Foundations",
  },
];
