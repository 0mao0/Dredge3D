// 多机位一键视觉验收脚本：基于最新 apps/demo/dist 启动预览，自动遍历黄金机位与入水过渡帧，
// 采集截图、相机六参数、FPS、分类型网络请求与 tilemap 重复次数，输出 report.json 与 index.html。
//
// 用法：
//   node apps/demo/scripts/verify-visual.mjs [--url=http://127.0.0.1:5199/] [--backend=gpu|swiftshader] [--out=screenshots/visual-xxx]
// 也可通过根目录 npm run verify:visual 调用。
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../../..");

// ── 参数解析 ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const explicitUrl = argValue("url", "");
const backendArg = argValue("backend", "gpu");
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const outDir = resolve(repoRoot, argValue("out", `screenshots/visual-${stamp}`));
mkdirSync(outDir, { recursive: true });

// ── 加载 playwright-core（兼容本地/全局/环境变量） ──────────────────────────
function loadPlaywrightCore() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    import.meta.url,
    process.env.APPDATA ? resolve(process.env.APPDATA, "npm/node_modules/playwright/package.json") : null,
    process.env.APPDATA ? resolve(process.env.APPDATA, "npm/node_modules/playwright-core/package.json") : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return createRequire(candidate)("playwright-core");
    } catch {
      /* 尝试下一个候选路径 */
    }
  }
  throw new Error("未找到 playwright-core：请安装或设置 PLAYWRIGHT_CORE_PATH");
}

// ── 预览服务管理 ────────────────────────────────────────────────────────────
/** 启动 vite preview 并等待端口就绪；返回 url 与停止函数。 */
async function startPreview(port) {
  const child = spawn(
    "npm",
    ["run", "preview", "-w", "@dredge3d/demo", "--", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    { cwd: repoRoot, shell: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return {
          url,
          stop: () => {
            if (process.platform === "win32") {
              spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
            } else {
              child.kill();
            }
          },
        };
      }
    } catch {
      /* 服务尚未就绪，继续轮询 */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  child.kill();
  throw new Error("预览服务启动超时");
}

// ── 黄金机位定义 ────────────────────────────────────────────────────────────
const GOLDEN_VIEWS = [
  { id: "mountain", label: "山区·闽江长门峡谷（带河流）", cam: "mountain", map: true, provider: "esri-imagery", waitMs: 14000 },
  {
    id: "chongming",
    label: "海边·崇明岛（黄蓝水域·泥沙质·大浪）",
    cam: "chongming",
    map: true,
    provider: "esri-imagery",
    waterPreset: { level: 1.55, waveScale: 2.15, bodyColor: [0.30, 0.28, 0.17], fresCap: 0.84, alphaFloor: 0.44, foam: 0.15 },
    sediment: 1.0,
    waitMs: 14000,
  },
  {
    id: "hainan",
    label: "海边·海南岛（天蓝水域·海边细砂·小浪）",
    cam: "hainan",
    map: true,
    provider: "esri-imagery",
    waterPreset: { level: 0.35, waveScale: 0.42, bodyColor: [0.032, 0.42, 0.68], fresCap: 0.66, alphaFloor: 0.38, foam: 0.0 },
    sediment: 0.0,
    waitMs: 14000,
  },
  { id: "coast-amap", label: "海边·海南岛 / 高德卫星", cam: "hainan", map: true, provider: "amap-imagery",
    waterPreset: { level: 0.35, waveScale: 0.42, bodyColor: [0.032, 0.42, 0.68], fresCap: 0.66, alphaFloor: 0.38, foam: 0.0 },
    sediment: 0.0, waitMs: 9000 },
  { id: "offshore", label: "海上·黄海外海", cam: "offshore", map: true, provider: "esri-imagery", waitMs: 10000 },
  { id: "sea", label: "默认站点·示例海域海面", cam: "sea", map: false, waitMs: 5000 },
  { id: "ship", label: "默认站点·外海锚位作业船", cam: "ship", map: false, waitMs: 6000 },
  { id: "sub", label: "默认站点·示例海域水下", cam: "sub", map: false, waitMs: 5000 },
  { id: "uwTerrain", label: "默认站点·示例海域海底", cam: "uwTerrain", map: false, waitMs: 5000 },
];

// 入水过渡 3 帧：沿用海面机位的经纬度与姿态，仅改高度。
const DIVE_FRAMES = [
  { id: "dive-01-above", label: "入水过渡·水面上方 +1.8m", cam: "sea", map: false, height: 1.8, waitMs: 4000 },
  { id: "dive-02-waterline", label: "入水过渡·水线 0.0m", cam: "sea", map: false, height: 0.0, waitMs: 4000 },
  { id: "dive-03-under", label: "入水过渡·水下 -2.5m", cam: "sea", map: false, height: -2.5, waitMs: 4000 },
];

// ── 网络请求分类 ────────────────────────────────────────────────────────────
/** 按 URL 归类请求，并统计 tilemap 单 URL 最大重复次数。 */
function classifyRequests(urls) {
  const counts = { total: urls.length, esriImagery: 0, terrainTilemap: 0, terrainTile: 0, amap: 0, local: 0, other: 0 };
  const tilemapCounts = new Map();
  for (const u of urls) {
    if (u.includes("/World_Imagery/MapServer/tile/")) counts.esriImagery++;
    else if (u.includes("/Terrain3D/ImageServer/tilemap/")) {
      counts.terrainTilemap++;
      tilemapCounts.set(u, (tilemapCounts.get(u) ?? 0) + 1);
    } else if (u.includes("/Terrain3D/ImageServer/tile/")) counts.terrainTile++;
    else if (u.includes("autonavi.com")) counts.amap++;
    else if (u.includes("127.0.0.1") || u.includes("localhost")) counts.local++;
    else counts.other++;
  }
  let tilemapMaxDuplicate = 0;
  for (const n of tilemapCounts.values()) tilemapMaxDuplicate = Math.max(tilemapMaxDuplicate, n);
  return { ...counts, tilemapMaxDuplicate };
}

// ── 浏览器启动 ──────────────────────────────────────────────────────────────
/** 按指定后端启动 Chromium；gpu 失败时自动回退 SwiftShader。 */
async function launchBrowser(chromium, backend) {
  const executablePath = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";
  const gpuArgs = ["--ignore-gpu-blocklist", "--enable-gpu-rasterization", "--disable-gpu-sandbox", "--disable-dev-shm-usage"];
  const swArgs = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--disable-gpu-sandbox", "--disable-dev-shm-usage"];
  if (backend === "swiftshader") {
    return { browser: await chromium.launch({ executablePath, headless: true, args: swArgs }), backend: "swiftshader" };
  }
  try {
    const browser = await chromium.launch({ executablePath, headless: true, args: gpuArgs });
    return { browser, backend: "gpu" };
  } catch {
    const browser = await chromium.launch({ executablePath, headless: true, args: swArgs });
    return { browser, backend: "swiftshader" };
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
const { chromium } = loadPlaywrightCore();
let preview = null;
let targetUrl = explicitUrl;
if (!targetUrl) {
  preview = await startPreview(5199);
  targetUrl = preview.url;
}

const { browser, backend } = await launchBrowser(chromium, backendArg);
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const consoleErrors = [];
const networkErrors = [];
const pageErrors = [];
let currentRequests = [];
page.on("console", (m) => {
  if (m.type() !== "error") return;
  const text = m.text();
  // 区分外部瓦片网络瞬断（如 ERR_NETWORK_CHANGED / ERR_TIMED_OUT）与应用代码报错。
  if (/^Failed to load resource: net::ERR_(NETWORK_CHANGED|TIMED_OUT|CONNECTION_|INTERNET_DISCONNECTED|ABORTED)/.test(text)) {
    networkErrors.push(text);
  } else {
    consoleErrors.push(text);
  }
});
page.on("pageerror", (e) => pageErrors.push(e.message));
page.on("request", (req) => currentRequests.push(req.url()));

await page.goto(targetUrl, { waitUntil: "load", timeout: 60000 });
// 等待引擎句柄与 ArcGIS 地形提供器就绪（最多 15s）。
await page
  .waitForFunction(
    () => {
      const h = window.__demoHandle || window.__dredge3d;
      return Boolean(h?.viewer?.terrainProvider?._hasAvailability);
    },
    { timeout: 15000 },
  )
  .catch(() => {});
await page.waitForTimeout(2500);

const bundle = await page.evaluate(() =>
  [...document.querySelectorAll("script")].map((s) => s.src).filter(Boolean),
);
const renderer = await page.evaluate(() => {
  try {
    const canvas = document.querySelector("canvas");
    const gl = canvas?.getContext("webgl2") || canvas?.getContext("webgl");
    if (!gl) return null;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  } catch {
    return null;
  }
});

/** 在页面内设置机位、底图源与时刻，并等待瓦片加载稳定。 */
async function applyView(view) {
  await page.evaluate((v) => {
    const handle = window.__demoHandle || window.__dredge3d;
    if (!handle) throw new Error("engine handle missing");
    const viewer = handle.viewer;
    const scene = handle.ctx.repo.scene();
    const cam = scene.cameras[v.cam];
    const deg2rad = Math.PI / 180;
    const ctl = viewer.scene.screenSpaceCameraController;
    const rawHeight = v.height !== undefined ? v.height : cam.destination[2];
    const isSub = rawHeight <= 1.0;
    const waterZ = handle.ctx.hydrology?.waterZ?.() ?? 0.0;
    // 水线/水下及入水过渡帧（≤ 2m）按实时海面 waterZ 偏移，确保精准落在水面上方、水线与水下。
    const height = rawHeight <= 2.0 ? waterZ + rawHeight : rawHeight;
    ctl.enableCollisionDetection = !isSub;
    ctl.minimumZoomDistance = isSub ? -20000 : 1.5;
    if (v.map !== undefined) handle.layers.setVisible("map", v.map);
    const mapEntry = handle.layers.entry("map");
    if (mapEntry?.layer?.setMapParams) {
      mapEntry.layer.setMapParams({ provider: v.provider ?? "esri-imagery" });
    }
    const waterEntry = handle.layers.entry("water");
    if (waterEntry?.layer) {
      if (v.waterPreset) {
        waterEntry.layer.setWaterParams?.(v.waterPreset);
        if (v.sediment !== undefined) waterEntry.layer.setBedSediment?.(v.sediment);
      } else {
        waterEntry.layer.resetWaterParams?.();
        waterEntry.layer.setBedSediment?.(0.5);
      }
    }
    handle.layers.broadcastEnvTime(v.hour ?? scene.demo.hourLocal);
    const dest = viewer.scene.globe.ellipsoid.cartographicToCartesian({
      longitude: cam.destination[0] * deg2rad,
      latitude: cam.destination[1] * deg2rad,
      height,
    });
    viewer.camera.setView({
      destination: dest,
      orientation: {
        heading: cam.heading * deg2rad,
        pitch: cam.pitch * deg2rad,
        roll: cam.roll * deg2rad,
      },
    });
  }, view);

  // 先让新机位至少渲染数帧触发瓦片队列刷新，避免误读上一机位残留的 tilesLoaded === true；
  // 需连续两次采样均 tilesLoaded 才提前结束，再额外稳定 600ms 让纹理上传完成。
  await page.evaluate(
    async ({ waitMs, needMap }) => {
      const handle = window.__demoHandle || window.__dredge3d;
      const viewer = handle.viewer;
      const raf = () => new Promise((r) => requestAnimationFrame(r));
      await raf();
      await raf();
      await raf();
      const start = performance.now();
      const minWait = needMap ? 2000 : 500;
      let stableHits = 0;
      while (performance.now() - start < waitMs) {
        const elapsed = performance.now() - start;
        if (elapsed >= minWait && viewer.scene.globe.tilesLoaded) {
          stableHits++;
          if (stableHits >= 2) break;
        } else {
          stableHits = 0;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      await new Promise((r) => setTimeout(r, 600));
    },
    { waitMs: view.waitMs, needMap: Boolean(view.map) },
  );
}

/** 读取当前相机六参数、tilesLoaded 与 1 秒内的 FPS。 */
async function collectMetrics() {
  return page.evaluate(async () => {
    const handle = window.__demoHandle || window.__dredge3d;
    const viewer = handle.viewer;
    const cam = viewer.camera;
    const carto = cam.positionCartographic;
    const rad2deg = 180 / Math.PI;
    const fps = await new Promise((resolve) => {
      let frames = 0;
      const start = performance.now();
      const tick = () => {
        frames++;
        const dt = performance.now() - start;
        if (dt >= 1000) resolve(Number(((frames * 1000) / dt).toFixed(1)));
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return {
      camera: {
        lon: Number((carto.longitude * rad2deg).toFixed(6)),
        lat: Number((carto.latitude * rad2deg).toFixed(6)),
        height: Number(carto.height.toFixed(1)),
        heading: Number((cam.heading * rad2deg).toFixed(4)),
        pitch: Number((cam.pitch * rad2deg).toFixed(4)),
        roll: Number((cam.roll * rad2deg).toFixed(4)),
      },
      tilesLoaded: viewer.scene.globe.tilesLoaded,
      fps,
    };
  });
}

const viewsReport = [];
const allViews = [...GOLDEN_VIEWS, ...DIVE_FRAMES];
for (const view of allViews) {
  currentRequests = [];
  await applyView(view);
  const metrics = await collectMetrics();
  const screenshot = `${view.id}.jpg`;
  await page.screenshot({ path: resolve(outDir, screenshot), type: "jpeg", quality: 85 });
  const network = classifyRequests(currentRequests);
  viewsReport.push({
    id: view.id,
    label: view.label,
    screenshot,
    ...metrics,
    network,
  });
  console.log(
    `[verify] ${view.id} camera=${JSON.stringify(metrics.camera)} fps=${metrics.fps} tilesLoaded=${metrics.tilesLoaded} ` +
      `req=${network.total} tilemapMaxDup=${network.tilemapMaxDuplicate}`,
  );
}

const overallTilemapMax = viewsReport.reduce((m, v) => Math.max(m, v.network.tilemapMaxDuplicate), 0);
const report = {
  generatedAt: new Date().toISOString(),
  url: targetUrl,
  bundle,
  backend,
  renderer,
  consoleErrors,
  networkErrors,
  pageErrors,
  views: viewsReport,
  summary: {
    tilemapMaxDuplicate: overallTilemapMax,
    consoleErrorCount: consoleErrors.length,
    networkErrorCount: networkErrors.length,
    pageErrorCount: pageErrors.length,
  },
};
writeFileSync(resolve(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");

// 生成单页汇总对比页面。
const cards = viewsReport
  .map(
    (v) => `<section class="card">
  <h2>${v.label}</h2>
  <img src="${v.screenshot}" alt="${v.label}" />
  <pre>${JSON.stringify({ camera: v.camera, fps: v.fps, tilesLoaded: v.tilesLoaded, network: v.network }, null, 2)}</pre>
</section>`,
  )
  .join("\n");
const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Dredge3D 视觉验收 · ${stamp}</title>
<style>
  body { margin: 0; padding: 24px; font-family: system-ui, sans-serif; background: #0f1720; color: #e6edf3; }
  header { margin-bottom: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(560px, 1fr)); gap: 20px; }
  .card { background: #16212c; border-radius: 10px; padding: 14px; }
  .card h2 { margin: 0 0 10px; font-size: 16px; }
  .card img { width: 100%; border-radius: 6px; display: block; }
  .card pre { font-size: 12px; color: #9fb3c8; overflow-x: auto; }
</style>
</head>
<body>
<header>
  <h1>Dredge3D 视觉验收报告</h1>
  <p>bundle: ${bundle.join(", ")} ｜ backend: ${backend} ｜ renderer: ${renderer ?? "unknown"} ｜ consoleErrors: ${consoleErrors.length} ｜ pageErrors: ${pageErrors.length} ｜ tilemapMaxDuplicate: ${overallTilemapMax}</p>
</header>
<div class="grid">
${cards}
</div>
</body>
</html>
`;
writeFileSync(resolve(outDir, "index.html"), html, "utf8");

console.log(`\n[verify] 报告已写入 ${resolve(outDir, "report.json")}`);
console.log(`[verify] 汇总页已写入 ${resolve(outDir, "index.html")}`);
console.log(`[verify] summary=${JSON.stringify(report.summary)}`);

await browser.close();
preview?.stop();

// 硬指标验收线：零报错且 tilemap 单 URL 重复不超过 2 次。
if (consoleErrors.length > 0 || pageErrors.length > 0 || overallTilemapMax > 2) {
  console.error("[verify] 硬指标未通过：请检查 report.json 中的 consoleErrors / pageErrors / tilemapMaxDuplicate");
  process.exit(1);
}
