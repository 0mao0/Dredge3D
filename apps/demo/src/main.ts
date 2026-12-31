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

// 作业船模型图层：模型长轴沿局部 +X，放大 1.5 倍后长约 66m。
// 模型原点在船身中部，船身浮筒底部约在局部 Z=-2.6，下方延伸的水下绞刀梯至局部 Z=-10.8；
// 放置高度 1.5m 使红漆船底没入水下、绿船壳吃水线贴合海面，水下绞刀/桩靴自然位于水体中。
const vesselLayer = createAssetLayerFactory({
  id: "vessel-dredger",
  type: "glb",
  name: "作业船",
  visible: true,
  source: { url: "/models/vessel-dredger.glb" },
  params: {
    lon: 134.2011,
    lat: 18.5186,
    height: 1.5,
    heading: -45,
    pitch: 0,
    roll: 0,
    scale: 1.5,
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
  // 底图与各图层默认可见（右侧对应复选框初始均为勾选状态）；如需纯净海面可手动取消勾选或点击对应视角按钮。
  mountFpsStats(handle);
  renderCameraPanel(handle);
  renderPanel(handle);
  (window as unknown as Record<string, unknown>).__demoHandle = handle;
}

boot().catch(showError);
