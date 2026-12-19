/// <reference types="vite/client" />

/** What Electron's preload gives the window (`electron/preload.cjs`); absent in a browser. */
interface PerchBridge {
  readonly token: string;
  readonly platform: string;
  pickFolder(): Promise<string | undefined>;
  reveal(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** Opens a file on this machine in the system's default app. */
  openPath(path: string): Promise<void>;
  /** Fetches the backend's bytes at `url` (or a `data:` URL) to a file named `name`, and opens it. */
  openFile(url: string, name: string): Promise<void>;
  onMenu(listener: (command: string) => void): () => void;
}

interface Window {
  readonly perch?: PerchBridge;
}

declare module "*.css";
