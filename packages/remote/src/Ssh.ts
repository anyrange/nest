// Machines reached over SSH (`nest.machines`, kind `ssh`): with nothing but an account there, it
// puts a server on the machine, starts it, and reaches it through a tunnel. It runs the system's
// own `ssh`, so a person's config, keys, agent and jump hosts are used as they are, and nothing of
// theirs passes through Nest.
//
// What it keeps there is under `~/.nest/servers/<name>`: the versions of the server, its data, its
// log, a token made there, and a Node where there was none new enough. The server is on that
// machine's loopback alone, and goes on when nobody is connected.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { connect as connectSocket, createServer } from "node:net";
import { join, relative, sep } from "node:path";
import { createInterface } from "node:readline";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MachineProblem, SSH_FORM } from "@nest/core/Machines";
import type { MachineKind, MachineLink, MachineRequest } from "@nest/core/Machines";

/** A server of your own, put there from this machine. */
export interface FilesServer {
  /**
   * The directory on this machine to put there: your app's server, bundled, with what it needs to
   * run beside it. A program built for one system runs on that one alone.
   */
  readonly files: string;
  /** What Node runs there: a file in `files`, by its path from it. */
  readonly entry: string;
  /** Its version. Default: made from what the files hold. */
  readonly version?: string;
}

/** A server that is a package of npm's: the machine installs it itself. */
export interface NpmServer {
  readonly package: string;
  readonly version: string;
  /** What Node runs: a file in the package, by its path from it. */
  readonly entry: string;
}

export type Server = FilesServer | NpmServer;

export interface SshOptions {
  /**
   * Which server a machine gets, or what makes it: called once, when a machine is first reached or
   * updated.
   */
  readonly server: Server | (() => Promise<Server>);
  /** What it is started with, beside its environment. */
  readonly args?: ReadonlyArray<string>;
  /**
   * Variables for it, beside those it is always given: `HOST` and `PORT` to listen on, the
   * `NEST_TOKEN` to take, and `NEST_DATA`, a directory for its store.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** Where Nest's routes are on it. Default `/`. */
  readonly path?: string;
  /** What its directory there is called, for an app that has its own. Default `nest`. */
  readonly name?: string;
  /** The `ssh` to run, with arguments of its own. Default `["ssh"]`. */
  readonly command?: readonly [string, ...ReadonlyArray<string>];
}

/** The Node a machine gets that has none new enough. */
const NODE = "v26.15.1";
const NODE_FROM = "https://nodejs.org/dist";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What `machine-up.js` is asked, as JSON in base64. */
interface Asked {
  readonly do: "open" | "update";
  readonly force: boolean;
  readonly version: string;
  readonly entry: string;
  readonly package?: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  /** Where Nest's routes are, with a `/` at both ends. */
  readonly path: string;
  readonly directory?: string;
}

/** What a line of the two scripts says. */
const Told = Schema.Struct({
  progress: Schema.optionalKey(Schema.String),
  ready: Schema.optionalKey(Schema.Struct({ port: Schema.Int, token: Schema.String })),
  /** The version whose files it is without. */
  need: Schema.optionalKey(Schema.String),
  failed: Schema.optionalKey(Schema.String),
});
type Told = typeof Told.Type;
const MARK = "@nest ";
const toldOf = Schema.decodeUnknownOption(Schema.fromJsonString(Told));

/** Every file of a directory, by its path in it, in one order everywhere. */
const filesOf = async (directory: string): Promise<ReadonlyArray<string>> => {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)))
    .toSorted();
};

const versionOf = async (directory: string): Promise<string> => {
  const hash = createHash("sha256");
  for (const file of await filesOf(directory)) {
    const path = join(directory, file);
    hash.update(`${file.split(sep).join("/")}\0`);
    // A link to a directory is where it leads.
    hash.update(await readFile(path).catch(async () => readlink(path)));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
};

const scriptOf = async (file: string) =>
  (await readFile(new URL(file, import.meta.url), "utf8")).trimEnd();

/** One word for a POSIX shell. */
const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** What `ssh` said when it could not get there, for the person. */
const problemOf = (host: string, said: string): MachineProblem => {
  if (/host key verification failed/i.test(said)) {
    return new MachineProblem(
      "unauthorized",
      `The key of ${host} is not one this machine knows: run \`ssh ${host}\` once, and accept it if it is right.`,
    );
  }
  if (/permission denied|too many authentication failures/i.test(said)) {
    return new MachineProblem(
      "unauthorized",
      `${host} did not let this machine in: \`ssh ${host}\` has to work without asking for a password.`,
    );
  }
  const last = said.trim().split("\n").at(-1)?.trim() ?? "";
  return new MachineProblem("unreachable", last === "" ? `ssh could not reach ${host}.` : last);
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        address !== null && typeof address === "object"
          ? resolve(address.port)
          : reject(new Error("There is no free port.")),
      );
    });
  });

const takes = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connectSocket(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const pause = (millis: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, millis);
  });

interface Ended {
  readonly code: number | null;
  /** The last of what it said on stderr. */
  readonly said: string;
}

/** How a process ended; fails when it could not be started. */
const endOf = (program: string, child: ChildProcess): Promise<Ended> => {
  let said = "";
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    said = (said + text).slice(-4000);
  });
  return new Promise((resolve, reject) => {
    child.once("error", (error) =>
      reject(
        "code" in error && error.code === "ENOENT"
          ? new MachineProblem("setup_failed", `There is no \`${program}\` on this machine.`)
          : error,
      ),
    );
    child.once("close", (code) => resolve({ code, said }));
  });
};

/** What every `ssh` is told, beside the person's own configuration. */
const CONFIG = [
  // Nobody is there to answer a question.
  "BatchMode=yes",
  "ConnectTimeout=20",
  "ServerAliveInterval=15",
  "ServerAliveCountMax=3",
  "RemoteCommand=none",
  "PermitLocalCommand=no",
  "ForwardAgent=no",
  "ForwardX11=no",
];

/** A way to reach a machine by its SSH host, which brings up the server there. */
export const ssh = (options: SshOptions): MachineKind => {
  const { name = "nest", command = ["ssh"] } = options;
  const [program, ...before] = command;
  if (!NAME.test(name)) {
    throw new TypeError(`"${name}" cannot name a directory: letters, digits, ".", "_" and "-".`);
  }
  const inner = (options.path ?? "/").replaceAll(/^\/+|\/+$/g, "");
  const path = inner === "" ? "/" : `/${inner}/`;

  let known: Promise<{ readonly server: Server; readonly version: string }> | undefined;
  const find = async () => {
    const server = typeof options.server === "function" ? await options.server() : options.server;
    const version =
      "files" in server ? (server.version ?? (await versionOf(server.files))) : server.version;
    if (!NAME.test(version)) {
      throw new TypeError(`"${version}" is not a version: letters, digits, ".", "_" and "-".`);
    }
    return { server, version };
  };
  /** Found once: the files of an app that runs do not change under it. */
  const shipped = async () => {
    known ??= find();
    try {
      return await known;
    } catch (error) {
      known = undefined;
      throw error;
    }
  };

  const start = (
    host: string,
    config: ReadonlyArray<string>,
    rest: ReadonlyArray<string>,
    signal?: AbortSignal,
  ) =>
    spawn(
      program,
      [...before, "-T", ...[...CONFIG, ...config].flatMap((option) => ["-o", option]), ...rest],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
  /** Runs a command there. */
  const run = (host: string, remote: string, signal: AbortSignal) =>
    start(host, ["ClearAllForwardings=yes"], ["--", host, remote], signal);

  /** Puts the files of the server there. */
  const send = async (host: string, need: string, files: string, signal: AbortSignal) => {
    // `machine-up.js` takes one that is whole, by its name, and no two come under one name.
    const unpack = [
      "set -eu",
      "umask 077",
      `cd "$HOME/.nest/servers/${name}/versions"`,
      "new=$(mktemp -d ./.new-XXXXXX)",
      `tar -xzf - -C "$new"`,
      `mv "$new" "./.whole-${need}-\${new##*-}"`,
    ].join("; ");
    const child = run(host, `exec sh -c ${quoted(unpack)}`, signal);
    const tar = spawn("tar", ["-czf", "-", "-C", files, "."], {
      stdio: ["ignore", "pipe", "pipe"],
      // Without the attributes a Mac keeps, which another `tar` warns of.
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      windowsHide: true,
      signal,
    });
    // What ssh says as it ends is the error to tell.
    child.stdin.on("error", () => tar.kill());
    tar.stdout.pipe(child.stdin);
    const [there, here] = await Promise.all([endOf(program, child), endOf("tar", tar)]);
    if (there.code === 255) {
      throw problemOf(host, there.said);
    }
    if (here.code !== 0 || there.code !== 0) {
      throw new MachineProblem(
        "setup_failed",
        `The server could not be put on ${host}: ${(here.code === 0 ? there : here).said.trim()}`,
      );
    }
  };

  /** Runs the two scripts there, and gives what they came to. */
  const ask = async (
    host: string,
    script: string,
    { progress, signal }: MachineRequest,
  ): Promise<Told> => {
    const child = run(host, "exec sh -s", signal);
    let last: Told = {};
    createInterface({ input: child.stdout }).on("line", (line) => {
      // A login shell may print anything beside.
      const told = line.startsWith(MARK) ? toldOf(line.slice(MARK.length)) : Option.none();
      if (Option.isSome(told)) {
        if (told.value.progress === undefined) {
          last = told.value;
        } else {
          progress(told.value.progress);
        }
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(script);
    const { code, said } = await endOf(program, child);
    if (last.ready !== undefined || last.need !== undefined) {
      return last;
    }
    if (last.failed !== undefined) {
      throw new MachineProblem("setup_failed", last.failed);
    }
    throw code === 255
      ? problemOf(host, said)
      : new MachineProblem(
          "setup_failed",
          `The server could not be set up on ${host}: ${said.trim() || `ssh ended with ${String(code)}.`}`,
        );
  };

  /** Sees that the server is up there, and gives where. */
  const bring = async (request: MachineRequest, what: Pick<Asked, "do" | "force">) => {
    const { settings, progress, signal } = request;
    const { host = "", directory } = settings;
    const { server, version } = await shipped();
    const asked: Asked = {
      ...what,
      version,
      args: options.args ?? [],
      env: options.env ?? {},
      path,
      ...("files" in server
        ? { entry: server.entry }
        : {
            entry: `node_modules/${server.package}/${server.entry}`,
            package: `${server.package}@${server.version}`,
          }),
      ...(directory === undefined ? {} : { directory }),
    };
    const script = [
      `NEST_NAME=${quoted(name)}`,
      `NEST_NODE=${NODE}`,
      `NEST_NODE_FROM=${quoted(process.env["NODEJS_ORG_MIRROR"] ?? NODE_FROM)}`,
      `NEST_ASKED=${Buffer.from(JSON.stringify(asked)).toString("base64")}`,
      await scriptOf("./machine-find-node.sh"),
      await scriptOf("./machine-up.js"),
      "@NEST_UP_ENDS",
      `mv -f "$up" "$base/up.mjs"`,
      // In its environment: the arguments of a program are for every account there to read.
      "export NEST_ASKED",
      `exec "$node" "$base/up.mjs" </dev/null`,
      "",
    ].join("\n");
    progress(`Connecting to ${host}`);
    let told = await ask(host, script, request);
    if (told.need !== undefined && "files" in server) {
      progress("Copying the server there");
      await send(host, asked.version, server.files, signal);
      told = await ask(host, script, request);
    }
    if (told.ready === undefined) {
      throw new MachineProblem("setup_failed", `${host} did not take the server.`);
    }
    return told.ready;
  };

  /** A tunnel from a port of this machine's loopback to one of that machine's. */
  const tunnel = async (
    host: string,
    there: number,
    signal: AbortSignal,
  ): Promise<Required<Pick<MachineLink, "closed" | "close">> & { readonly port: number }> => {
    const port = await freePort();
    signal.throwIfAborted();
    const child = start(
      host,
      // A connection of its own: one that is shared would end with whoever began it.
      ["ExitOnForwardFailure=yes", "ControlMaster=no", "ControlPath=none"],
      ["-N", "-L", `127.0.0.1:${port}:127.0.0.1:${there}`, "--", host],
    );
    let ended: Ended | undefined;
    const closed = endOf(program, child).then((end) => {
      ended = end;
    });
    const close = () => void child.kill();
    try {
      while (!(await Promise.race([takes(port), closed.then(() => false)]))) {
        if (ended !== undefined) {
          throw problemOf(host, ended.said);
        }
        signal.throwIfAborted();
        await pause(50);
      }
    } catch (error) {
      close();
      throw error;
    }
    // It ends with this process, however that does: a parent that is gone closes nothing.
    process.once("exit", close);
    void closed.then(() => process.off("exit", close));
    return { port, closed, close };
  };

  return {
    ...SSH_FORM,
    open: async (request) => {
      const { port: there, token } = await bring(request, { do: "open", force: false });
      request.progress("Opening a tunnel");
      const { port, ...way } = await tunnel(request.settings["host"] ?? "", there, request.signal);
      return { ...way, url: `http://127.0.0.1:${port}${path}`, token };
    },
    update: async (request) => {
      await bring(request, { do: "update", force: request.force });
    },
  };
};
