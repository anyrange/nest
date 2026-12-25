import { Preset } from "../../../../../src/effect.ts";

/** Workspace access: a run of it whose process died is reported, not run again. */
export default Preset.make({ access: "workspace" });
