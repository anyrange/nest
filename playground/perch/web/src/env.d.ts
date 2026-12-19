/// <reference types="vite/client" />

/** What Electron's preload gives the window (`electron/preload.cjs`); absent in a browser. */
interface PerchBridge {
  readonly token: string;
  readonly platform: string;
  pickFolder(): Promise<string | undefined>;
  reveal(path: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  onMenu(listener: (command: string) => void): () => void;
}

interface Window {
  readonly perch?: PerchBridge;
}

declare module "*.css";
