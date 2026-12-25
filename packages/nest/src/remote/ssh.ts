// `nest/remote/ssh`: machines reached over SSH, for `nest.machines` (`machineKinds`). `createNest` has it
// built in, putting `nest serve` of its own version on a machine; an app gives its own server:
//
// ```ts
// import { createNest } from "nest";
// import { ssh } from "nest/remote/ssh";
//
// const nest = await createNest({
//   machineKinds: { ssh: ssh({ name: "my-app", server: { files: "dist/server", entry: "main.js" } }) },
// });
// ```
import { readFile } from "node:fs/promises";

import { ssh as sshOf } from "@nest/remote/Ssh";
import type { NpmServer, SshOptions } from "@nest/remote/Ssh";
import type { MachineKind } from "@nest/core/Machines";
import * as Schema from "effect/Schema";

export type { FilesServer, NpmServer, SshOptions } from "@nest/remote/Ssh";

const Manifest = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, version: Schema.String }),
);

/** `nest serve`, of the version that runs here. */
const stock = async (): Promise<NpmServer> => {
  // Beside `src/` and beside `dist/`, each with this module in its `remote/`.
  const manifest = await readFile(new URL("../../package.json", import.meta.url), "utf8");
  const { name, version } = Schema.decodeUnknownSync(Manifest)(manifest);
  return { package: name, version, entry: "dist/bin.js" };
};

/** What `ssh` takes, with `nest serve` as the server when none is given. */
export interface SshKindOptions extends Omit<SshOptions, "server"> {
  readonly server?: SshOptions["server"];
}

/** Machines reached by an SSH host, which are given a server when they have none. */
export const ssh = ({ server, args = [], ...options }: SshKindOptions = {}): MachineKind =>
  sshOf({
    ...options,
    server: server ?? stock,
    // It has a token of the main Nest's alone: what each client may do there is said with it.
    args: server === undefined ? ["serve", "--manage", ...args] : args,
  });
