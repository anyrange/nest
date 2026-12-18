// The types of `pi-extension.js`, for its tests: Pi loads the JavaScript itself.

/** An MCP server as the extension registers it: over HTTP (`url`) or stdio (`command`). */
export interface McpServerEntry {
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly exposure: string;
  readonly description?: string;
}

/** What the extension uses of Pi's extension API. */
export interface PiExtensionApi {
  readonly registerMcpServer: (name: string, config: McpServerEntry) => void;
}

/** What `createMcpExtension`'s options give that the extension sets. */
export interface McpExtensionOptions {
  readonly loadConfig: () => {
    readonly servers: ReadonlyArray<unknown>;
    readonly errors: ReadonlyArray<string>;
  };
}

/** Pi's `createMcpExtension`: its MCP support, as an extension. */
export type CreateMcpExtension = (
  options: McpExtensionOptions,
) => (pi: PiExtensionApi) => void | Promise<void>;

/** The extension, with Pi's `createMcpExtension` or another. */
export declare function createNestExtension(options?: {
  readonly createMcpExtension?: CreateMcpExtension | undefined;
}): (pi: PiExtensionApi) => Promise<void>;

declare const nest: (pi: PiExtensionApi) => Promise<void>;
export default nest;
