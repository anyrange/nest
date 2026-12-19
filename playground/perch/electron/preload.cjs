// What the window may ask of the desktop, and the backend's token, by Electron's context bridge.
// A sandboxed preload is CommonJS.
// oxlint-disable-next-line typescript/no-require-imports -- a sandboxed preload cannot import
const { contextBridge, ipcRenderer } = require("electron");

const tokenArgument = process.argv.find((argument) => argument.startsWith("--perch-token="));

contextBridge.exposeInMainWorld("perch", {
  token: tokenArgument === undefined ? "" : tokenArgument.slice("--perch-token=".length),
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke("perch:pick-folder"),
  reveal: (path) => ipcRenderer.invoke("perch:reveal", path),
  openExternal: (url) => ipcRenderer.invoke("perch:open-external", url),
  openPath: (path) => ipcRenderer.invoke("perch:open-path", path),
  openFile: (url, name) => ipcRenderer.invoke("perch:open-file", url, name),
  onMenu: (listener) => {
    const handler = (_event, command) => listener(command);
    ipcRenderer.on("perch:menu", handler);
    return () => ipcRenderer.removeListener("perch:menu", handler);
  },
});
