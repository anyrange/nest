// A project's own icon, as T3 shows one beside each project: the first favicon, app icon or logo
// found where web apps, sites and docs keep them. None found, the window draws the name's initial.
import { readFile, stat } from "node:fs/promises";
import * as NodePath from "node:path";

const PLACES = [
  "favicon.svg",
  "favicon.png",
  "favicon.ico",
  "public/favicon.svg",
  "public/favicon.png",
  "public/favicon.ico",
  "public/icon.svg",
  "public/icon.png",
  "public/logo.svg",
  "app/icon.svg",
  "app/icon.png",
  "app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "src/app/favicon.ico",
  "static/favicon.svg",
  "static/favicon.png",
  "static/favicon.ico",
  "assets/icon.png",
  "assets/logo.svg",
  "web/public/favicon.svg",
  "web/public/favicon.ico",
  "apps/web/public/favicon.svg",
  "apps/web/public/favicon.ico",
  "apps/web/app/favicon.ico",
  "docs/public/logo.svg",
  "docs/assets/favicon-32.png",
  "docs/assets/icon-dark.svg",
  "docs/assets/logo.svg",
  ".github/logo.svg",
  "build/icon.png",
  "resources/icon.png",
  "docs/public/favicon.svg",
  "icon.svg",
  "icon.png",
  "logo.svg",
  "logo.png",
];

const TYPES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** The project's icon, at most 512 KB, or `undefined` for none. */
export const findIcon = async (
  root: string,
): Promise<{ readonly type: string; readonly bytes: Buffer } | undefined> => {
  for (const place of PLACES) {
    const path = NodePath.join(root, place);
    const info = await stat(path).catch(() => undefined);
    if (info?.isFile() === true && info.size > 0 && info.size <= 512 * 1024) {
      const type = TYPES[NodePath.extname(path)];
      if (type !== undefined) {
        return { type, bytes: await readFile(path) };
      }
    }
  }
  return undefined;
};
