// `nest`: the plain API, with everything there: the built-in harnesses (Claude Code, Codex, Antigravity, Pi),
// whose code loads the first time one is used, and the core they run on. `createNest()` with no
// options works. The implementation is the private packages, bundled into this one when it is
// packed; `nest/core` is the core alone, for a host that assembles its harnesses by hand.
// oxlint-disable import/export -- this module's createNest, with the built-ins, takes the place of the core's
export * from "@nest/core";
export { createNest } from "./Builtins.ts";
