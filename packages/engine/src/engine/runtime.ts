import * as Cesium from "cesium";
import { DEFAULT_HEIGHT_SCALE, siteClockIso } from "../config";
import { createEventBus, type LayerContext } from "../core/context";
import type { LayerFactory } from "../core/layer";
import { createOutlets } from "../core/outlets";
import { LayerRegistry } from "../core/registry";
import type { DikeSpec, EngineRepository, ProjectManifest, TideTableSpec } from "../core/repo";
import type { SceneContent } from "../core/scene";
import { createTerrain } from "../core/terrain";
import { installTideTable } from "../core/tide";
import { isUnderwater } from "../core/underwaterState";
import { debugHook } from "../core/debug";
import { atmosphereLayer } from "../layers/atmosphere";
import { cloudsLayer } from "../layers/clouds";
import { waterLayer } from "../layers/water";
import { configureWaterFrame } from "../layers/water/mesh";
import { patchArcGisTilemapAvailability } from "../core/arcgisTerrain";
import { assembleLayers } from "./assemble";
import { ENGINE_VERSION, evaluatePlugins } from "./plugins";
import { createMemoryRepository } from "./repository";
import type { DredgePlugin, PluginDiagnostic, RegisteredPlugin } from "./types";

/** Layers every Dredge3D engine instance gets: atmosphere, clouds and water. */
export const CORE_LAYERS: readonly LayerFactory[] = [atmosphereLayer, cloudsLayer, waterLayer];

export { patchArcGisTilemapAvailability } from "../core/arcgisTerrain";

export interface CreateEngineOptions {
  /** Element that hosts the Cesium viewer canvas. */
  container: HTMLElement;
  /** Scene content (site, demo clock, cameras). */
  scene: SceneContent;
  /** Optional repository override; when omitted an in-memory repo is built from the fields below. */
  repo?: EngineRepository;
  project?: ProjectManifest;
  dikes?: readonly DikeSpec[];
  tideTable?: TideTableSpec;
  /** Plugins to evaluate and mount. */
  plugins?: readonly DredgePlugin[];
  /** Parsed offline license JSON. */
  license?: unknown;
  /** Overrides OFFICIAL_LICENSE_PUBLIC_KEY (tests / private deployments). */
  licensePublicKey?: string;
  engineVersion?: string;
  /** Cesium viewer resolution scale applied before layers are created. */
  initialResolution?: number;
  /** Extra core layers (advanced); appended to CORE_LAYERS. */
  extraCoreLayers?: readonly LayerFactory[];
  /** 是否异步加载免 Key 全球 3D 地形（ArcGIS WorldElevation3D）；默认 true，失败静默回退椭球。 */
  enableWorldTerrain?: boolean;
  now?: Date;
}

export interface EngineHandle {
  viewer: Cesium.Viewer;
  ctx: LayerContext;
  layers: LayerRegistry;
  /** Plugins that passed validation and licensing. */
  plugins: readonly RegisteredPlugin[];
  /** Why the other plugins were skipped. */
  diagnostics: readonly PluginDiagnostic[];
  engineVersion: string;
  /** Creates and registers an additional layer at runtime (e.g. uploaded project asset layers). */
  addLayer(factory: LayerFactory): Promise<void>;
  dispose(): void;
}

/**
 * Create a Dredge3D scene: evaluate plugins → assemble the layer list →
 * build the Cesium viewer → instantiate layers in dependency order.
 */
export async function createEngine(options: CreateEngineOptions): Promise<EngineHandle> {
  const engineVersion = options.engineVersion ?? ENGINE_VERSION;

  // 1. Plugin gate + dependency graph are validated before any rendering resource exists.
  const { enabled, diagnostics } = await evaluatePlugins({
    plugins: options.plugins ?? [],
    engineVersion,
    license: options.license,
    licensePublicKey: options.licensePublicKey,
    now: options.now,
  });
  const factories = assembleLayers([...CORE_LAYERS, ...(options.extraCoreLayers ?? [])], enabled);

  // 2. Resolve content before creating the viewer; fatal content errors leave nothing behind.
  const repo = options.repo ?? createMemoryRepository({
    scene: options.scene,
    dikes: options.dikes,
    tideTable: options.tideTable,
    project: options.project,
  });
  const sceneContent = repo.scene();
  configureWaterFrame(sceneContent.site.bounds);
  installTideTable(repo.tideTable());

  let viewer: Cesium.Viewer | null = null;
  try {
    viewer = new Cesium.Viewer(options.container, {
      terrainProvider: new Cesium.EllipsoidTerrainProvider(),
      baseLayer: false,
      animation: false,
      timeline: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      infoBox: false,
      selectionIndicator: false,
      fullscreenButton: false,
      vrButton: false,
      shouldAnimate: false,
      msaaSamples: 0,
      orderIndependentTranslucency: false,
      useBrowserRecommendedResolution: false,
      contextOptions: {
        webgl: { powerPreference: "high-performance" },
      },
    });
    viewer.resolutionScale = options.initialResolution ?? 1.0;
    // 项目不接 Cesium ion 服务（baseLayer 关闭、影像走本地瓦片与引擎水面），
    // 隐藏 ion 默认水印；将来若接 ion 影像，需按 ion 条款恢复署名。
    (viewer.cesiumWidget.creditContainer as HTMLElement).style.display = "none";

    const scene = viewer.scene;
    const globe = scene.globe;
    globe.show = true;
    globe.baseColor = Cesium.Color.fromCssColorString("#0a4b60");
    globe.showGroundAtmosphere = false;
    globe.enableLighting = false;
    globe.depthTestAgainstTerrain = false;
    // 卫片/地形瓦片加载策略：开启祖先预加载确保跨区跳转 1-2 秒内逐级出图（false 会把整屏锁死在无影像 L0 直至最深层叶瓦片全就绪）；
    // 关闭兄弟预加载节省带宽、扩大缓存并提高各影像/地形源并发上限。
    globe.maximumScreenSpaceError = 2.8;
    globe.preloadAncestors = true;
    globe.preloadSiblings = false;
    globe.tileCacheSize = 500;
    // 充分利用 HTTP/2 多路复用，提高 Esri / 高德影像与地形瓦片的并发请求上限。
    Cesium.RequestScheduler.requestsByServer["server.arcgisonline.com:443"] = 18;
    Cesium.RequestScheduler.requestsByServer["elevation3d.arcgis.com:443"] = 18;
    Cesium.RequestScheduler.requestsByServer["webst01.is.autonavi.com:443"] = 18;
    Cesium.RequestScheduler.requestsByServer["webst02.is.autonavi.com:443"] = 18;
    Cesium.RequestScheduler.requestsByServer["webst03.is.autonavi.com:443"] = 18;
    Cesium.RequestScheduler.requestsByServer["webst04.is.autonavi.com:443"] = 18;

    scene.backgroundColor = Cesium.Color.fromCssColorString("#8fc7e8");
    if (scene.skyBox) scene.skyBox.show = false;
    if (scene.skyAtmosphere) scene.skyAtmosphere.show = false;

    scene.fog.enabled = false;
    scene.highDynamicRange = false;
    scene.postProcessStages.fxaa.enabled = true;
    scene.postProcessStages.bloom.enabled = false;
    scene.screenSpaceCameraController.minimumZoomDistance = 1.5;
    scene.screenSpaceCameraController.maximumZoomDistance = 24_000_000;

    viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
      siteClockIso(sceneContent.demo.date, sceneContent.demo.hourLocal, sceneContent.site.origin.lon),
    );
    viewer.clock.shouldAnimate = false;
    if (scene.moon) scene.moon.show = false;

    // 异步加载免 Key 全球 3D 地形（ArcGIS WorldElevation3D）：山区/海边视角呈现真实山体起伏与海岸线。
    // 加载失败或离线时静默保留 EllipsoidTerrainProvider，不阻塞引擎启动。
    let worldTerrainReady = false;
    if (options.enableWorldTerrain !== false) {
      void Cesium.ArcGISTiledElevationTerrainProvider.fromUrl(
        "https://elevation3d.arcgis.com/arcgis/rest/services/WorldElevation3D/Terrain3D/ImageServer",
      )
        .then((provider) => {
          if (viewer && !viewer.isDestroyed()) {
            patchArcGisTilemapAvailability(provider);
            viewer.terrainProvider = provider;
            worldTerrainReady = true;
          }
        })
        .catch(() => {
          /* 离线或服务不可达时保持椭球地形 */
        });
    }

    const ctx: LayerContext = {
      repo,
      viewer,
      exaggeration: DEFAULT_HEIGHT_SCALE,
      hydrology: null,
      pipelinesOn: true,
      outlets: createOutlets(),
      seafloor: null,
      fillSurface: null,
      time: null,
      fillMask: null,
      vessel: null,
      surfaceVersion: 0,
      events: createEventBus(),
    } as unknown as LayerContext;
    ctx.terrain = createTerrain(ctx);
    const layers = new LayerRegistry(ctx);

    for (const factory of factories) {
      const layer = await factory.create(ctx);
      layers.add(factory.id, factory.label, factory.domain, layer, layer.initialVisible ?? factory.defaultVisible);
    }

    // 3D 地形就绪后，水上视角开启地形深度测试让山体自然遮挡水面切出真实海岸线；
    // 水线/水下视角必须关闭，避免 0m 地球瓦片遮挡斯涅尔窗与临时砂底。
    const offTerrainDepth = scene.preRender.addEventListener(() => {
      if (!worldTerrainReady) return;
      const waterZ = ctx.hydrology?.waterZ() ?? 1.3;
      const h = scene.camera.positionCartographic.height;
      const wantDepth = !isUnderwater() && h > waterZ - 0.15;
      if (globe.depthTestAgainstTerrain !== wantDepth) globe.depthTestAgainstTerrain = wantDepth;
    });

    const initial = sceneContent.cameras[sceneContent.defaultView ?? "home"];
    viewer.camera.setView({
      destination: Cesium.Cartesian3.fromDegrees(...initial.destination),
      orientation: {
        heading: Cesium.Math.toRadians(initial.heading),
        pitch: Cesium.Math.toRadians(initial.pitch),
        roll: Cesium.Math.toRadians(initial.roll),
      },
    });

    const handle: EngineHandle = {
      viewer,
      ctx,
      layers,
      plugins: enabled,
      diagnostics,
      engineVersion,
      async addLayer(factory: LayerFactory) {
        if (layers.entry(factory.id)) throw new Error(`图层 id 已存在：${factory.id}`);
        const layer = await factory.create(ctx);
        if (viewer!.isDestroyed()) {
          layer.dispose?.();
          throw new Error("引擎已销毁，无法添加图层");
        }
        layers.add(factory.id, factory.label, factory.domain, layer, layer.initialVisible ?? factory.defaultVisible);
      },
      dispose() {
        offTerrainDepth();
        for (const entry of [...layers.list()].reverse()) layers.remove(entry.id);
        if (viewer && !viewer.isDestroyed()) viewer.destroy();
      },
    };
    debugHook("__dredge3d", handle);
    return handle;
  } catch (error) {
    // 半成品装配失败时回收已创建的 Cesium 资源，避免遗留 WebGL 上下文。
    if (viewer && !viewer.isDestroyed()) {
      try {
        viewer.destroy();
      } catch {
        // ignore cleanup failure, rethrow original error
      }
    }
    throw error;
  }
}
