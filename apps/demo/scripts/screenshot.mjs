// Dev-only smoke screenshot: opens the built demo in real Chrome (software WebGL) and saves a frame.
// Usage: node scripts/screenshot.mjs [url] [outPng]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../../..");

// playwright-core is an optional dev tool: install it locally or point
// PLAYWRIGHT_CORE_PATH at any package.json that can resolve it.
const require = createRequire(process.env.PLAYWRIGHT_CORE_PATH ?? import.meta.url);
const { chromium } = require("playwright-core");

const url = process.argv[2] ?? "http://127.0.0.1:5192/";
const out = resolve(process.argv[3] ?? `${repoRoot}/screenshots/m1-engine-demo.png`);
mkdirSync(dirname(out), { recursive: true });

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--disable-gpu-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const logs = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(url, { waitUntil: "load", timeout: 60000 });
await page.waitForTimeout(9000);
const state = await page.evaluate(() => ({
  hud: document.getElementById("layers")?.textContent ?? null,
  error: document.getElementById("error")?.style.display === "block" ? document.getElementById("error")?.textContent : null,
  handle: Boolean(window.__dredge3d),
  handleKeys: window.__dredge3d ? Object.keys(window.__dredge3d) : [],
  layers: window.__dredge3d?.layers?.list?.().map((l) => ({ id: l.id, label: l.label, visible: l.visible })) ?? [],
  canvases: [...document.querySelectorAll("canvas")].map((c) => ({ w: c.width, h: c.height })),
}));
await page.screenshot({ path: out });
console.log(JSON.stringify(state, null, 2));
console.log("--- console (last 25) ---");
for (const line of logs.slice(-25)) console.log(line.slice(0, 400));
console.log("saved:", out);
await browser.close();
