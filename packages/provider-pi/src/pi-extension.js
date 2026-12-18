// The MCP servers of a Pi session: Nest's tools, and the host's own servers. Pi loads this
// extension (`--extension`) and connects what it registers with its MCP support. Plain
// JavaScript, so Pi loads it from node_modules too. A server's tools reach the model as
// `mcp__<server>__<tool>`, Nest's as `mcp__nest__<tool>`.
//
// At `full` access Pi's own MCP support (`builtin:mcp`) connects them, beside the machine's
// `mcp.json`. Below (`NEST_MCP_ISOLATED`), Pi runs without its built-in extensions, and this one
// starts a copy of that support (`createMcpExtension`) that reads no `mcp.json`: no server of the
// machine's or the checkout's starts, and none takes the place of Nest's or the host's by its name.
//
// Pi's module is imported as it is: Pi resolves it for the extensions it loads, from wherever they
// are, where an `import()` of it would look in Nest's own `node_modules`.
import * as piModule from "@earendil-works/pi-coding-agent";

/** Where this process keeps what it was given: Pi loads an extension again for each session. */
const GIVEN = Symbol.for("nest.pi.mcp");

/** Whether a variable is one of Nest's for this extension. */
const isNest = (name) => name.startsWith("NEST_MCP_") || name === "NEST_EXTRA_MCP_SERVERS";

/**
 * What Nest gave in the environment, taken out of it: it holds credentials, and every command and
 * MCP server Pi starts inherits its environment.
 */
function given() {
  const {
    NEST_MCP_URL: url,
    NEST_MCP_HEADERS: headers,
    NEST_EXTRA_MCP_SERVERS: servers,
    NEST_MCP_ISOLATED: isolated,
  } = process.env;
  for (const name of Object.keys(process.env).filter(isNest)) {
    delete process.env[name];
  }
  if (url || servers) {
    globalThis[GIVEN] = {
      url,
      headers: JSON.parse(headers || "{}"),
      servers: JSON.parse(servers || "[]"),
      isolated: isolated === "1",
    };
  }
  return globalThis[GIVEN];
}

/**
 * A header's or variable's value as Pi must be told it to use it as it is: Pi runs one that starts
 * with `!` as a command, and replaces `$NAME` from the environment.
 */
const literal = (value) => value.replaceAll("$", () => "$$").replace(/^!/, () => "$!");

const literals = (values) =>
  Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, literal(value)]));

/** No server of a file's: only those registered (`pi.registerMcpServer`). */
const NO_CONFIG = () => ({ servers: [], errors: [] });

/**
 * The extension, with Pi's `createMcpExtension` (its own by default; one Pi too old to have it
 * gives none).
 */
export function createNestExtension({ createMcpExtension = piModule.createMcpExtension } = {}) {
  return async function nest(pi) {
    const mcp = given();

    if (mcp === undefined) {
      return;
    }

    if (mcp.isolated) {
      if (typeof createMcpExtension !== "function") {
        // Without a copy that reads no file, none is connected: Pi's own would start the
        // machine's servers too.
        process.stderr.write(
          "Nest: this Pi has no createMcpExtension, so below full access no MCP server is connected.\n",
        );
        return;
      }
      await createMcpExtension({ loadConfig: NO_CONFIG })(pi);
    }

    if (mcp.url) {
      pi.registerMcpServer("nest", {
        url: mcp.url,
        headers: literals(mcp.headers),
        // Direct: the model sees every tool without searching, and the first prompt waits for them.
        exposure: "direct",
        description: "The tools of the application that runs this agent",
      });
    }

    for (const server of mcp.servers) {
      try {
        pi.registerMcpServer(
          server.name,
          server.transport === "http"
            ? { url: server.url, headers: literals(server.headers), exposure: "direct" }
            : {
                command: server.command,
                args: server.args ?? [],
                env: literals(server.env),
                ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
                exposure: "direct",
              },
        );
      } catch (error) {
        // One that Pi will not take does not keep the others from it.
        process.stderr.write(
          `Nest: Pi did not take the MCP server ${server.name}: ${String(error)}\n`,
        );
      }
    }
  };
}

export default createNestExtension();
