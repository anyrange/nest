// What the main process checks before it opens an attachment in the system's default app. The
// window asks with a path or an address; neither is trusted, since an agent chose what it holds.
import * as NodePath from "node:path";

/**
 * Kinds the system would run rather than show: a program, a script, an installer, a shortcut.
 * Perch shows such a file in Finder instead of opening it.
 */
const RUNS = new Set([
  ".app",
  ".applescript",
  ".bat",
  ".cmd",
  ".com",
  ".command",
  ".cpl",
  ".dmg",
  ".exe",
  ".fileloc",
  ".inetloc",
  ".jar",
  ".js",
  ".jse",
  ".lnk",
  ".msi",
  ".pkg",
  ".prefpane",
  ".ps1",
  ".scpt",
  ".scr",
  ".sh",
  ".terminal",
  ".tool",
  ".url",
  ".vbs",
  ".webloc",
  ".workflow",
]);

/** Whether opening `path` would run something, by its name or its mode's execute bits. */
export const runsWhenOpened = (path: string, mode: number): boolean =>
  RUNS.has(NodePath.extname(path).toLowerCase()) || (mode & 0o111) !== 0;

/** `path` as one the window may ask to open: absolute and plain, or `undefined`. */
export const checkedPath = (path: unknown): string | undefined =>
  typeof path === "string" &&
  path !== "" &&
  !path.includes("\0") &&
  NodePath.isAbsolute(path) &&
  NodePath.normalize(path) === path
    ? path
    : undefined;

/**
 * `url` as one whose bytes the window may ask to open: the attachment route of the backend at
 * `backend` or of a machine it reaches, or a `data:` URL. Anything else is `undefined`.
 */
export const checkedFileUrl = (url: unknown, backend: string): string | undefined => {
  if (typeof url !== "string") {
    return undefined;
  }
  if (/^data:[^,]*;base64,/i.test(url)) {
    return url;
  }
  let parsed: URL;
  let base: URL;
  try {
    parsed = new URL(url);
    base = new URL(backend);
  } catch {
    return undefined;
  }
  return parsed.origin === base.origin &&
    /^(\/nest\/machines\/[^/]+\/app)?\/nest\/attachments\/[^/]+$/.test(parsed.pathname)
    ? parsed.href
    : undefined;
};

/** A name safe to write in a folder of its own: no directory, nothing hidden, never empty. */
export const safeName = (name: unknown): string => {
  const plain =
    typeof name === "string"
      ? NodePath.basename(name.replaceAll("\\", "/"))
          .split("")
          .map((char) => (char.charCodeAt(0) < 32 || '<>:"|?*'.includes(char) ? "_" : char))
          .join("")
          .replace(/^\.+/, "")
          .slice(0, 200)
      : "";
  return plain === "" ? "attachment" : plain;
};
