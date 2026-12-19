// Takes pictures of Perch's window, for looking at it while building: `electron scripts/shot.ts
// <url with #token=...> <out-dir> [steps.json]`. Each step is `{ "name", "js"?, "wait"? }`: the
// JavaScript runs in the page, then after `wait` ms the window is saved as `<name>.png`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as NodePath from "node:path";

import { app, BrowserWindow } from "electron";

const [url, out, stepsFile] = process.argv
  .slice(2)
  .filter((argument) => !argument.startsWith("--"));
if (url === undefined || out === undefined) {
  console.error("usage: electron scripts/shot.ts <url> <out-dir> [steps.json]");
  process.exit(2);
}

interface Step {
  readonly name: string;
  readonly js?: string;
  readonly wait?: number;
  readonly width?: number;
  readonly height?: number;
}

const steps: ReadonlyArray<Step> =
  stepsFile === undefined
    ? [{ name: "window", wait: 2500 }]
    : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a file of steps written by hand for this script
      (JSON.parse(readFileSync(stepsFile, "utf8")) as ReadonlyArray<Step>);

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

mkdirSync(out, { recursive: true });

setTimeout(() => {
  console.log("gave up after 120s");
  app.exit(1);
}, 120_000).unref();

// Not a top-level await: Electron holds `ready` until the main module has finished loading.
// oxlint-disable-next-line unicorn/prefer-top-level-await -- see above
void app.whenReady().then(async () => {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    backgroundColor: "#151515",
    webPreferences: { offscreen: false },
  });
  window.webContents.on("console-message", (details) => {
    if (details.level === "error" || details.level === "warning") {
      console.log(`[page ${details.level}] ${details.message}`);
    }
  });
  // A reload while loading (Vite's, on an edit) rejects the load though the page comes up.
  await window.loadURL(url).catch((error: unknown) => console.log("load:", String(error)));
  for (const step of steps) {
    if (step.width !== undefined || step.height !== undefined) {
      window.setContentSize(step.width ?? 1440, step.height ?? 900);
    }
    if (step.js !== undefined) {
      try {
        const result: unknown = await window.webContents.executeJavaScript(step.js, true);
        if (result !== undefined) {
          console.log(`[${step.name}]`, JSON.stringify(result));
        }
      } catch (error) {
        console.log(`[${step.name}] failed:`, error);
      }
    }
    await sleep(step.wait ?? 800);
    const image = await window.webContents.capturePage();
    writeFileSync(NodePath.join(out, `${step.name}.png`), image.toPNG());
    console.log(`saved ${step.name}.png`);
  }
  app.quit();
});
