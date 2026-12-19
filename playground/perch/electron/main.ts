// Perch's Electron main process. It starts the backend (`server/main.ts`) with Electron's own
// Node, waits for its `PERCH_READY` line, and opens one window on the backend's address. The
// backend owns Nest; this process owns windows, menus and what only the desktop can do (a folder
// picker, Finder). Quitting closes the backend's stdin, which stops it; Nest keeps unfinished runs
// in its store and goes on with them at the next start.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import * as NodePath from "node:path";
import { createInterface } from "node:readline";

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from "electron";
import type { MenuItemConstructorOptions } from "electron";

import { checkedFileUrl, checkedPath, runsWhenOpened, safeName } from "./open.ts";

const here = import.meta.dirname;
const root = NodePath.dirname(here);
const dev = process.env["PERCH_DEV"] === "1" || !app.isPackaged;
const dataDir = process.env["PERCH_DATA"] ?? NodePath.join(app.getPath("userData"), "data");

app.setName("Perch");
nativeTheme.themeSource = "dark";

let backend: ChildProcess | undefined;
let connection: { url: string; token: string } | undefined;
let window: BrowserWindow | undefined;

/** The PATH of the person's login shell: an app started from the Dock has only the system's. */
const loginPath = async (): Promise<string | undefined> => {
  if (process.platform === "win32") {
    return undefined;
  }
  const userShell = process.env["SHELL"] ?? "/bin/zsh";
  return new Promise((resolve) => {
    const child = spawn(userShell, ["-ilc", "printf '__PATH__%s' \"$PATH\""], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve(undefined);
    }, 4000);
    child.on("close", () => {
      clearTimeout(timer);
      const match = /__PATH__(.*)$/s.exec(out);
      resolve(match?.[1]?.trim() || undefined);
    });
  });
};

const startBackend = async (): Promise<{ url: string; token: string }> => {
  const path = await loginPath();
  const child = spawn(
    process.execPath,
    [NodePath.join(root, "server", "main.ts"), "--data", dataDir, ...(dev ? ["--dev"] : [])],
    {
      cwd: root,
      env: {
        ...process.env,
        ...(path === undefined ? {} : { PATH: path }),
        ELECTRON_RUN_AS_NODE: "1",
        PERCH_PARENT: "electron",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  backend = child;
  child.stderr?.on("data", (chunk: Buffer) =>
    process.stderr.write(`[backend] ${chunk.toString()}`),
  );
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line.startsWith("PERCH_READY ")) {
        try {
          const parsed: unknown = JSON.parse(line.slice("PERCH_READY ".length));
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "url" in parsed &&
            "token" in parsed &&
            typeof parsed.url === "string" &&
            typeof parsed.token === "string"
          ) {
            resolve({ url: parsed.url, token: parsed.token });
          }
        } catch (error) {
          reject(error);
        }
      } else {
        process.stdout.write(`[backend] ${line}\n`);
      }
    });
    child.on("exit", (code) => {
      reject(new Error(`The backend stopped (${code ?? "signal"}).`));
      if (connection !== undefined && !quitting) {
        void dialog
          .showMessageBox({
            type: "error",
            message: "Perch's backend stopped",
            detail: "Threads in progress are kept in the store. Restart Perch to go on with them.",
            buttons: ["Restart", "Quit"],
          })
          .then(({ response }) => {
            if (response === 0) {
              app.relaunch();
            }
            app.quit();
          });
      }
    });
  });
};

const send = (command: string) => window?.webContents.send("perch:menu", command);

const buildMenu = () => {
  const template: Array<MenuItemConstructorOptions> = [
    {
      label: "Perch",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => send("settings") },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        { label: "New Thread", accelerator: "CmdOrCtrl+N", click: () => send("new-thread") },
        { label: "Search…", accelerator: "CmdOrCtrl+K", click: () => send("palette") },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Sidebar",
          accelerator: "CmdOrCtrl+B",
          click: () => send("toggle-sidebar"),
        },
        {
          label: "Toggle Inspector",
          accelerator: "CmdOrCtrl+I",
          click: () => send("toggle-inspector"),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
};

const openWindow = () => {
  if (connection === undefined) {
    return;
  }
  window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 820,
    minHeight: 540,
    title: "Perch",
    backgroundColor: "#171717",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 18 },
    show: false,
    webPreferences: {
      preload: NodePath.join(here, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Text at T3's size: the page is set at 13px for 1×, and reads small beside it.
      zoomFactor: 1.1,
      additionalArguments: [`--perch-token=${connection.token}`],
    },
  });
  window.once("ready-to-show", () => window?.show());
  // Links open in the browser; the window never leaves Perch's page.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (connection !== undefined && !url.startsWith(connection.url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });
  window.on("closed", () => {
    window = undefined;
  });
  void window.loadURL(connection.url);
};

ipcMain.handle("perch:pick-folder", async () => {
  const options = {
    properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
    title: "Add a project",
  };
  const result =
    window === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(window, options);
  return result.canceled ? undefined : result.filePaths[0];
});
ipcMain.handle("perch:reveal", (_event, path: unknown) => {
  if (typeof path === "string") {
    shell.showItemInFolder(path);
  }
});
ipcMain.handle("perch:open-external", async (_event, url: unknown) => {
  if (typeof url === "string" && /^https?:\/\//.test(url)) {
    await shell.openExternal(url);
  }
});

/** Opens a file in the system's default app, or shows it in Finder if opening it would run it. */
const openInApp = async (path: string) => {
  const info = await stat(path);
  if (!info.isFile()) {
    throw new Error(`${path} is not a file.`);
  }
  if (runsWhenOpened(path, info.mode)) {
    shell.showItemInFolder(path);
    return;
  }
  const error = await shell.openPath(path);
  if (error !== "") {
    throw new Error(error);
  }
};
// An attachment on this machine, by its path.
ipcMain.handle("perch:open-path", async (event, path: unknown) => {
  const checked = checkedPath(path);
  if (event.sender !== window?.webContents || checked === undefined) {
    throw new Error("Perch opens only an absolute path to a file.");
  }
  await openInApp(checked);
});
// Bytes the backend keeps (or a `data:` URL): written to a folder of their own, then opened.
ipcMain.handle("perch:open-file", async (event, url: unknown, name: unknown) => {
  const checked = connection === undefined ? undefined : checkedFileUrl(url, connection.url);
  if (event.sender !== window?.webContents || checked === undefined) {
    throw new Error("Perch opens only its own attachments.");
  }
  const response = await fetch(checked);
  if (!response.ok) {
    throw new Error(`Could not read the attachment (${response.status}).`);
  }
  const folder = await mkdtemp(NodePath.join(app.getPath("temp"), "perch-attachment-"));
  const path = NodePath.join(folder, safeName(name));
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  await openInApp(path);
});

let quitting = false;
app.on("before-quit", () => {
  quitting = true;
  backend?.stdin?.end();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (window === undefined) {
    openWindow();
  }
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (window !== undefined) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
    }
  });
  // Not a top-level await: Electron holds `ready` until the main module has finished loading.
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- see above
  void app.whenReady().then(async () => {
    buildMenu();
    try {
      connection = await startBackend();
      openWindow();
    } catch (error) {
      dialog.showErrorBox(
        "Perch could not start",
        error instanceof Error ? error.message : String(error),
      );
      app.quit();
    }
  });
}
