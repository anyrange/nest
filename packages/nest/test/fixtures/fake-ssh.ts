// An `ssh` to this very machine, with `FAKE_SSH_HOME` as the home there: a command runs in `sh`, and
// `-N -L` forwards a port. What it was called with goes to `FAKE_SSH_LOG`, a line of JSON each time.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { connect, createServer } from "node:net";

const args = process.argv.slice(2);
const home = process.env["FAKE_SSH_HOME"] ?? "";
const end = args.indexOf("--");
const [host = "", ...command] = args.slice(end + 1);
appendFileSync(process.env["FAKE_SSH_LOG"] ?? "/dev/null", `${JSON.stringify(args)}\n`);

const refuse = (said: string) => {
  process.stderr.write(`${said}\n`);
  process.exit(255);
};

const forward = args.indexOf("-L");
if (host === "denied") {
  refuse("me@denied: Permission denied (publickey).");
} else if (host === "stranger") {
  refuse("No ED25519 host key is known for stranger.\nHost key verification failed.");
} else if (host === "nowhere") {
  refuse("ssh: Could not resolve hostname nowhere: nodename nor servname provided");
} else if (forward === -1) {
  const child = spawn("/bin/sh", ["-c", command.join(" ")], {
    cwd: home,
    stdio: "inherit",
    env: {
      HOME: home,
      SHELL: "/bin/sh",
      PATH: process.env["FAKE_SSH_PATH"] ?? "/usr/bin:/bin",
    },
  });
  child.on("close", (code) => process.exit(code ?? 1));
} else {
  const [, here, , there] = (args[forward + 1] ?? "").split(":");
  createServer((socket) => {
    const to = connect(Number(there), "127.0.0.1");
    socket.pipe(to).pipe(socket);
    socket.on("error", () => to.destroy());
    to.on("error", () => socket.destroy());
  }).listen(Number(here), "127.0.0.1");
}
