import Stats from "stats.js";
import { createEngine, createAssetLayerFactory, mapLayer, type DikeSpec, type EngineHandle, type ProjectManifest, type SceneContent, type TideTableSpec } from "@dredge3d/engine";
import sceneJson from "./content/scene.json";
import dikesJson from "./content/dikes.json";
import tideJson from "./content/tide.json";
import projectJson from "./content/project.json";
import { renderPanel } from "./panel";

const errorEl = document.getElementById("error");

function showError(error: unknown): void {
  if (errorEl) {
    errorEl.style.display = "block";
    errorEl.textContent = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  }
}

interface CamSpec {
  lon: number;
  lat: number;
  height: number;
  heading: number;
  pitch: number;
  roll: number;
}

/** 左下角实时视角面板：显示当前相机参数，复制按钮把参数写成 JSON 进剪贴板。 */
function renderCameraPanel(handle: EngineHandle): void {
  const valEl = document.getElementById("cam-val");
  const copyBtn = document.getElementById("cam-copy");
  if (!valEl || !copyBtn) return;
  const camera = handle.viewer.camera;
  const deg = (rad: number): number => +(((rad * 180) / Math.PI).toFixed(4));
  let current: CamSpec = { lon: 0, lat: 0, height: 0, heading: 0, pitch: 0, roll: 0 };
  const update = (): void => {
    const c = camera.positionCartographic;
    current = {
      lon: +(((c.longitude * 180) / Math.PI).toFixed(6)),
      lat: +(((c.latitude * 180) / Math.PI).toFixed(6)),
      height: +c.height.toFixed(1),
      heading: deg(camera.heading),
      pitch: deg(camera.pitch),
      roll: deg(camera.roll),
    };
    valEl.textContent =
      `lon ${current.lon}  lat ${current.lat}  height ${current.height}m  ` +
      `heading ${current.heading}°  pitch ${current.pitch}°  roll ${current.roll}°`;
  };
  update();
  window.setInterval(update, 250);
  copyBtn.addEventListener("click", () => {
    navigator.clipboard
      .writeText(JSON.stringify(current))
      .then(() => {
        copyBtn.textContent = "已复制";
      })
      .catch(() => {
        copyBtn.textContent = "复制失败";
      })
      .finally(() => {
        window.setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1500);
      });
  });
}

// 作业船模型图层：放大 1.5 倍后全长约 62m。
// marine=true 时 height 为相对实时海面 waterZ 的高程偏移：-0.45m 使红漆船底实沉水下 ~1.1m、
// 露出恰当红漆吃水带与干舷、船尾蓝色浮筒半浸水面，波谷经过也不会悬空。
const vesselLayer = createAssetLayerFactory({
  id: "vessel-dredger",
  type: "glb",
  name: "作业船",
  visible: true,
  source: { url: "/models/vessel-dredger.glb" },
  params: {
    lon: 134.2011,
    lat: 18.5186,
    height: -0.45,
    heading: -45,
    pitch: 0,
    roll: 0,
    scale: 1.5,
    // 原生 Model + 海工着色器 + 浮体交互：接触阴影、柔和碎浪水线与波浪倒影。
    marine: true,
    axisMeters: [28.5, 9.6, -1.2],
    footprint: [4.0, 18.8, 1.8],
    colors: [
      [0.32, 0.075, 0.06],
      [0.08, 0.19, 0.125],
      [0.44, 0.48, 0.5],
    ],
  },
});

/** 左上角 stats.js 实时帧率面板：rAF 驱动 stats.update()，测真实帧间隔与 FPS（点击面板切换 FPS / MS）。 */
function mountFpsStats(handle: EngineHandle): void {
  const stats = new Stats();
  stats.showPanel(0);
  Object.assign(stats.dom.style, {
    position: "fixed",
    left: "10px",
    top: "10px",
    zIndex: "50",
  });
  document.body.append(stats.dom);
  const tick = (): void => {
    if (handle.viewer.isDestroyed()) return;
    stats.update();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function boot(): Promise<void> {
  const container = document.getElementById("app");
  if (!container) throw new Error("#app container missing");
  const handle = await createEngine({
    container,
    scene: sceneJson as unknown as SceneContent,
    dikes: (dikesJson as unknown as { dikes: DikeSpec[] }).dikes,
    tideTable: tideJson as unknown as TideTableSpec,
    project: projectJson as unknown as ProjectManifest,
    extraCoreLayers: [mapLayer, vesselLayer],
  });
  // 默认视图为纯海域 sea 时初始关闭底图，避免首屏前几秒纯蓝占位卡顿；切到山区/沙滩等自动开启。
  if ((sceneJson.defaultView ?? "sea") === "sea") {
    handle.layers.setVisible("map", false);
  }
  mountFpsStats(handle);
  renderCameraPanel(handle);
  renderPanel(handle);
  (window as unknown as Record<string, unknown>).__demoHandle = handle;
}

boot().catch(showError);
