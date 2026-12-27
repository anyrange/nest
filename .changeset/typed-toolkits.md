---
"@anyrange/nest": minor
---

A toolkit has a schema of its options, and its tools are typed by their schemas. `defineToolkit` takes `options` (any Standard Schema) and `tools: (tool) => [tool({ ... })]`, whose `run` has its input, options and caller typed; `audience` and `effect` default to `"agent"` and `"write"`, and a tool of `defineTool` may be in the list. A preset or a dispatch switches it on with `toolkits: { ...notes.on({ prefix: "- " }), delegation: true }`, and off with `notes.off()`. A misspelt toolkit or option no longer compiles.

To migrate: give the options' type as a schema (`defineToolkit<{ prefix: string }>({ ... })` becomes `options: z.object({ prefix: z.string() })`), wrap each tool in `tool(...)`, and write `...notes.on({ ... })` for `notes: { ... }`. `check` now gets the decoded options, and is only for what a schema cannot say, such as which presets there are. With `Toolkit.make` it is the same, with an Effect Schema.
