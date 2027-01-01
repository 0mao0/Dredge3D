/** 场景内容契约：站点、演示时间、视角预设、巡游与深槽流线。 */

export const VIEW_KEYS = [
  "delta", "home", "sea", "dike", "pipe", "h3", "fill", "sub", "uwTerrain", "waterline", "ship", "t1",
  "mountain", "beach", "coast", "chongming", "hainan", "offshore",
] as const;
export type ViewKey = (typeof VIEW_KEYS)[number];

export interface SceneCamera {
  destination: [number, number, number];
  heading: number;
  pitch: number;
  roll: number;
}

export interface ViewLayerSpec {
  on: string[];
  outletOnly?: boolean;
}

export interface TourChapterSpec {
  title: string;
  note: string;
  destination: [number, number, number];
  heading: number;
  pitch: number;
  roll?: number;
  duration: number;
}

export interface SceneContent {
  /** 素材根路径（以 / 开头、以 / 结尾）；图层贴图/专题图/底图从这里解析。 */
  assetBase: string;
  /** 页面品牌素材（相对 assetBase）：横幅、导航高亮、标题字体。 */
  brand: { top: string; navActive: string; font: string };
  site: {
    name: string;
    center: { lon: number; lat: number };
    origin: { lon: number; lat: number; height: number };
    bounds: { west: number; south: number; east: number; north: number };
  };
  demo: { date: string; hourLocal: number };
  /** 装配时的初始视角：指定用哪个相机预设；缺省 home。 */
  defaultView?: ViewKey;
  cameras: Record<ViewKey, SceneCamera>;
  viewLayers: Partial<Record<ViewKey, ViewLayerSpec>>;
  viewNames: Record<ViewKey, string>;
  viewDescriptions: Partial<Record<ViewKey, string>>;
  deepChannel: Array<[number, number]>;
  underwaterBounds: { west: number; east: number; south: number; north: number };
  waveFocus: { lon: number; lat: number };
  flow: {
    bounds: { west: number; east: number; south: number; north: number };
    vortices: Array<{ lon: number; lat: number; r: number; s: number }>;
    samplePoint: { lon: number; lat: number };
    phasePoint: { lon: number; lat: number };
    particleFallback: { lon: number; lat: number };
    dikeSplitLon: number;
  };
  seagrassCenters: Array<{ lon: number; lat: number }>;
  fallbackFloorRef: { lon: number; lat: number };
  basemap: {
    bounds: { west: number; south: number; east: number; north: number };
    localTilesBase: string;
    localTilesBounds: { west: number; south: number; east: number; north: number };
  };
  terrainJson: string;
  tour: TourChapterSpec[];
}
