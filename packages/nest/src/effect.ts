// `nest/effect`: the Effect API, with everything there: `layer` has the built-in harnesses
// (Claude Code, Codex, Antigravity, Pi), whose code loads the first time one is used. `nest/core/effect` is
// the same API over the core alone.
// oxlint-disable import/export -- this module's layer, with the built-ins, takes the place of the core's
export * from "@nest/core/effect";
export { builtins, layer } from "./Builtins.ts";
