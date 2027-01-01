import * as Cesium from "cesium";
import type { Layer, LayerFactory } from "../core/layer";
import { isUnderwater } from "../core/underwaterState";

/**
 * 地图底图图层（可选核心层）。
 *
 * 底图影像由 Cesium 的 ImageryLayer 叠加到地球上，和 Engine 自带的
 * 水面 / 天空渲染互不依赖。Studio 把它作为「地图」基础图层使用；
 * 引擎自身的默认图层栈不包含它（由宿主通过 extraCoreLayers 传入）。
 */
export type MapProviderId = "none" | "osm" | "esri-imagery" | "esri-street" | "carto-dark" | "amap-imagery" | "custom";

export interface MapProviderDef {
  id: Exclude<MapProviderId, "custom">;
  label: string;
  /** null = 不着影像（纯 globe.baseColor）。 */
  url: string | null;
  credit: string;
  maximumLevel?: number;
  /** 可选子域名列表（模板中用 {s} 占位），用于突破浏览器单域并发限制。 */
  subdomains?: readonly string[];
}

/** 内置公共瓦片源（均为 XYZ 模板）。联网可用；离线请选「无底图」或自定义本地瓦片地址。 */
export const MAP_PROVIDERS: readonly MapProviderDef[] = [
  { id: "none", label: "无底图（纯色）", url: null, credit: "" },
  {
    id: "osm",
    label: "OpenStreetMap 街道",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    credit: "© OpenStreetMap contributors",
    maximumLevel: 19,
  },
  {
    id: "esri-imagery",
    label: "Esri 卫星影像",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    credit: "Esri, Maxar, Earthstar Geographics",
    // z17（约 1.2 m/px）显著消除近中景丘陵模糊感，同时避免 z18~19 狂拉瓦片。
    maximumLevel: 17,
  },
  {
    id: "amap-imagery",
    label: "高德卫星（国内极速）",
    url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
    subdomains: ["1", "2", "3", "4"],
    credit: "高德地图",
    maximumLevel: 17,
  },
  {
    id: "esri-street",
    label: "Esri 街道地图",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
    credit: "Esri",
    maximumLevel: 19,
  },
  {
    id: "carto-dark",
    label: "CARTO 深色",
    url: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
    credit: "© OpenStreetMap contributors © CARTO",
    maximumLevel: 19,
  },
];

/** 地图图层全部可调参数（全部可序列化，方便宿主持久化）。 */
export interface MapTunables {
  provider: MapProviderId;
  /** provider = custom 时使用的 XYZ 模板地址，如 https://host/{z}/{x}/{y}.png */
  url: string;
  /** 影像层整体不透明度 0..1 */
  opacity: number;
  /** 亮度（Cesium ImageryLayer.brightness，1 为原样） */
  brightness: number;
  /** 对比度 */
  contrast: number;
  /** 饱和度（0 = 灰度） */
  saturation: number;
  /** 伽马 */
  gamma: number;
  /** 色相偏移（度，0..360） */
  hue: number;
  /** 无影像时地球底色（十六进制） */
  baseColor: string;
  /** 是否开启 Cesium 地表大气散射（仅作用于地球地形/卫片，水下自动避让） */
  groundAtmosphere: boolean;
  /** 地表大气散射光照强度（globe.atmosphereLightIntensity） */
  atmoLightIntensity: number;
  /** 地表大气饱和度偏移（globe.atmosphereSaturationShift） */
  atmoSaturationShift: number;
  /** 地表大气明度偏移（globe.atmosphereBrightnessShift） */
  atmoBrightnessShift: number;
  /** 是否开启空气透视雾（scene.fog.enabled，水下自动避让） */
  fogEnabled: boolean;
  /** 空气透视雾浓度（scene.fog.density） */
  fogDensity: number;
  /** 卫片/地形精细度（globe.maximumScreenSpaceError，越小越清晰） */
  detailSse: number;
}

export const DEFAULT_MAP_TUNABLES: MapTunables = {
  provider: "esri-imagery",
  url: "",
  opacity: 1,
  brightness: 0.96,
  contrast: 1.02,
  saturation: 0.96,
  gamma: 1.02,
  hue: 0,
  baseColor: "#0a4b60",
  groundAtmosphere: true,
  atmoLightIntensity: 11.5,
  atmoSaturationShift: 0.04,
  atmoBrightnessShift: 0.0,
  fogEnabled: true,
  fogDensity: 0.00008,
  detailSse: 2.0,
};

export interface MapLayerStatus {
  provider: MapProviderId;
  url: string | null;
  active: boolean;
  tileErrors: number;
}

export interface MapLayer extends Layer {
  getMapParams(): MapTunables;
  setMapParams(patch: Partial<MapTunables>): MapTunables;
  resetMapParams(): MapTunables;
  getMapStatus(): MapLayerStatus;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

const MAP_PROVIDER_IDS: readonly MapProviderId[] = [
  "none",
  "osm",
  "esri-imagery",
  "esri-street",
  "carto-dark",
  "amap-imagery",
  "custom",
];

const isMapProviderId = (v: unknown): v is MapProviderId =>
  typeof v === "string" && (MAP_PROVIDER_IDS as readonly string[]).includes(v);

const finiteOr = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

const boolOr = (v: unknown, fallback: boolean): boolean => (typeof v === "boolean" ? v : fallback);

const strOr = (v: unknown, fallback: string): string => (typeof v === "string" ? v : fallback);

/**
 * 将任意（含旧版本缺失字段的）地图参数补齐并钳位到合法范围。
 *
 * @param input 部分或完整的地图参数。
 * @returns 完整且已钳位的 MapTunables。
 */
export function clampMapTunables(input: Partial<MapTunables> = {}): MapTunables {
  const d = DEFAULT_MAP_TUNABLES;
  const src = input as Record<string, unknown>;
  return {
    provider: isMapProviderId(src.provider) ? src.provider : d.provider,
    url: strOr(src.url, d.url),
    opacity: clamp(finiteOr(src.opacity, d.opacity), 0, 1),
    brightness: clamp(finiteOr(src.brightness, d.brightness), 0, 3),
    contrast: clamp(finiteOr(src.contrast, d.contrast), 0, 3),
    saturation: clamp(finiteOr(src.saturation, d.saturation), 0, 3),
    gamma: clamp(finiteOr(src.gamma, d.gamma), 0.1, 3),
    hue: clamp(finiteOr(src.hue, d.hue), 0, 360),
    baseColor: strOr(src.baseColor, d.baseColor),
    groundAtmosphere: boolOr(src.groundAtmosphere, d.groundAtmosphere),
    atmoLightIntensity: clamp(finiteOr(src.atmoLightIntensity, d.atmoLightIntensity), 2, 24),
    atmoSaturationShift: clamp(finiteOr(src.atmoSaturationShift, d.atmoSaturationShift), -0.5, 0.5),
    atmoBrightnessShift: clamp(finiteOr(src.atmoBrightnessShift, d.atmoBrightnessShift), -0.5, 0.5),
    fogEnabled: boolOr(src.fogEnabled, d.fogEnabled),
    fogDensity: clamp(finiteOr(src.fogDensity, d.fogDensity), 0, 0.001),
    detailSse: clamp(finiteOr(src.detailSse, d.detailSse), 1, 4),
  };
}

export const mapLayer: LayerFactory = {
  id: "map",
  label: "地图",
  domain: "surface",
  defaultVisible: true,
  create(ctx) {
    const viewer = ctx.viewer;
    let params: MapTunables = { ...DEFAULT_MAP_TUNABLES };
    let visible = true;
    let imagery: Cesium.ImageryLayer | null = null;
    let loadedKey: string | null = null;
    let tileErrors = 0;
    let errorListener: (() => void) | null = null;
    let lastUnderwater = isUnderwater();

    const resolveUrl = (p: MapTunables): string | null => {
      if (p.provider === "custom") return p.url.trim() || null;
      const def = MAP_PROVIDERS.find((d) => d.id === p.provider);
      return def?.url ?? null;
    };

    const dropImagery = (): void => {
      if (errorListener) {
        errorListener();
        errorListener = null;
      }
      if (imagery) {
        viewer.imageryLayers.remove(imagery, true);
        imagery = null;
      }
      loadedKey = null;
    };

    const rebuildImagery = (): void => {
      const url = resolveUrl(params);
      const key = url ? `${params.provider}|${url}` : null;
      if (key === loadedKey) return;
      dropImagery();
      if (!key || !url) return;
      try {
        const def = MAP_PROVIDERS.find((d) => d.id === params.provider);
        const provider = new Cesium.UrlTemplateImageryProvider({
          url,
          ...(def?.credit ? { credit: def.credit } : {}),
          ...(def?.maximumLevel !== undefined ? { maximumLevel: def.maximumLevel } : {}),
          ...(def?.subdomains ? { subdomains: [...def.subdomains] } : {}),
        });
        errorListener = provider.errorEvent.addEventListener(() => {
          tileErrors += 1;
        });
        imagery = viewer.imageryLayers.addImageryProvider(provider);
        loadedKey = key;
        tileErrors = 0;
      } catch {
        // 无效模板（例如空地址）时保持无影像，待用户修正后再次尝试。
        dropImagery();
      }
    };

    /** 应用影像层着色与地球底色。 */
    const applyImagery = (): void => {
      rebuildImagery();
      if (imagery) {
        imagery.show = visible;
        imagery.alpha = clamp(params.opacity, 0, 1);
        imagery.brightness = clamp(params.brightness, 0, 3);
        imagery.contrast = clamp(params.contrast, 0, 3);
        imagery.saturation = clamp(params.saturation, 0, 3);
        imagery.gamma = clamp(params.gamma, 0.1, 3);
        imagery.hue = Cesium.Math.toRadians(params.hue);
      }
      const base = Cesium.Color.fromCssColorString(params.baseColor || "#0a4b60");
      if (base) viewer.scene.globe.baseColor = base;
    };

    /**
     * 应用地表大气散射、空气透视雾与卫片精细度。
     * 底图隐藏或相机入水时自动关闭地表大气与雾，避免污染纯净海面与水下光学。
     */
    const applyScene = (): void => {
      const globe = viewer.scene.globe;
      const fog = viewer.scene.fog;
      const active = visible && !isUnderwater();
      const groundAtmo = active && params.groundAtmosphere;
      globe.showGroundAtmosphere = groundAtmo;
      globe.dynamicAtmosphereLighting = groundAtmo;
      globe.dynamicAtmosphereLightingFromSun = groundAtmo;
      globe.atmosphereLightIntensity = clamp(params.atmoLightIntensity, 2, 24);
      globe.atmosphereSaturationShift = clamp(params.atmoSaturationShift, -0.5, 0.5);
      globe.atmosphereBrightnessShift = clamp(params.atmoBrightnessShift, -0.5, 0.5);
      globe.maximumScreenSpaceError = clamp(params.detailSse, 1, 4);
      fog.enabled = active && params.fogEnabled;
      fog.density = clamp(params.fogDensity, 0, 0.001);
      fog.visualDensityScalar = 0.35;
      fog.minimumBrightness = 0.12;
    };

    const apply = (): void => {
      applyImagery();
      applyScene();
    };

    apply();

    // 水下状态切换时自动避让/恢复地表大气与雾，避免每帧重复写入。
    const onPreRender = (): void => {
      const uw = isUnderwater();
      if (uw !== lastUnderwater) {
        lastUnderwater = uw;
        applyScene();
      }
    };
    viewer.scene.preRender.addEventListener(onPreRender);

    return {
      setVisible(v: boolean) {
        visible = v;
        if (imagery) imagery.show = v;
        applyScene();
      },
      getMapParams: () => ({ ...params }),
      setMapParams(patch: Partial<MapTunables>) {
        params = clampMapTunables({ ...params, ...patch });
        apply();
        return { ...params };
      },
      resetMapParams() {
        params = { ...DEFAULT_MAP_TUNABLES };
        apply();
        return { ...params };
      },
      getMapStatus: () => ({
        provider: params.provider,
        url: resolveUrl(params),
        active: imagery !== null,
        tileErrors,
      }),
      dispose() {
        viewer.scene.preRender.removeEventListener(onPreRender);
        dropImagery();
      },
    } satisfies MapLayer;
  },
};
