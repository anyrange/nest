// `nest/ssh`: machines reached over SSH, for `nest.machines` (`machineKinds`). `createNest` has it
// built in, putting `nest serve` of its own version on a machine; an app gives its own server:
//
// ```ts
// import { createNest } from "nest";
// import { ssh } from "nest/ssh";
//
// const nest = await createNest({
//   machineKinds: { ssh: ssh({ name: "my-app", server: { files: "dist/server", entry: "main.js" } }) },
// });
// ```
import { readFile } from "node:fs/promises";

import { ssh as sshOf } from "@nest/machine-ssh";
import type { FilesServer, NpmServer, SshOptions } from "@nest/machine-ssh";
import { SSH_FORM } from "@nest/core/Machines";
import type { MachineKind } from "@nest/core/Machines";
import * as Schema from "effect/Schema";

export type { FilesServer, NpmServer, SshOptions } from "@nest/machine-ssh";

const Manifest = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, version: Schema.String }),
);

/** `nest serve`, of the version that runs here. */
const stock = async (): Promise<NpmServer> => {
  // Beside `src/` and beside `dist/`.
  const manifest = await readFile(new URL("../package.json", import.meta.url), "utf8");
  const { name, version } = Schema.decodeUnknownSync(Manifest)(manifest);
  return { package: name, version, entry: "dist/bin.js" };
};

/** What `ssh` takes, with `nest serve` as the server when none is given. */
export interface SshKindOptions extends Omit<SshOptions, "server"> {
  readonly server?: FilesServer | NpmServer;
}

/** Machines reached by an SSH host, which are given a server when they have none. */
export const ssh = (options: SshKindOptions = {}): MachineKind => {
  const { server, args = [], ...rest } = options;
  if (server !== undefined) {
    return sshOf({ ...rest, args, server });
  }
  let made: Promise<MachineKind> | undefined;
  // It has a user of its own there: what each client may do there is said by its token here.
  const kind = () =>
    (made ??= stock().then((nest) =>
      sshOf({ ...rest, args: ["serve", "--manage", ...args], server: nest }),
    ));
  return {
    ...SSH_FORM,
    open: async (request) => (await kind()).open(request),
    update: async (request) => (await kind()).update?.(request),
  };
};
