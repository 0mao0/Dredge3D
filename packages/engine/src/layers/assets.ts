import * as Cesium from "cesium";
import type { LayerContext } from "../core/context";
import type { Layer, LayerFactory } from "../core/layer";
import { createMarineModelShader } from "../core/marineModelShader";

/**
 * Asset layers — project data uploaded by users and stored by the Dredge3D server:
 *   vector  GeoJSON features (points / lines / polygons) with cartographic style
 *   tileset 3D Tiles tileset (tileset.json URL)
 *   glb     binary glTF model placed by lon/lat/height/heading/pitch/roll/scale
 *   3dgs    3D Tiles with KHR_gaussian_splatting (SPZ) content, rendered by Cesium
 *
 * The engine only reads plain layer records (same JSON shape the REST API returns),
 * so it stays free of any server or content-pack import.
 */

export type AssetLayerType = "vector" | "tileset" | "glb" | "3dgs";

export interface AssetLayerSource {
  assetId?: string;
  /** Tileset / GLB URL (API path). */
  url?: string;
  /** GeoJSON FeatureCollection URL for vector layers. */
  featuresUrl?: string;
  entry?: string;
  format?: string;
  fileName?: string;
  [key: string]: unknown;
}

export interface AssetLayerRecord {
  id: string;
  type: AssetLayerType;
  name?: string;
  visible?: boolean;
  params?: Record<string, unknown>;
  style?: Record<string, unknown>;
  source?: AssetLayerSource;
}

export interface VectorStyle {
  strokeColor: string;
  lineWidth: number;
  fillColor: string;
  fillOpacity: number;
  pointSize: number;
  clampToGround: boolean;
  heightOffset: number;
}

export const DEFAULT_VECTOR_STYLE: VectorStyle = {
  strokeColor: "#ffd166",
  lineWidth: 2,
  fillColor: "#ffd166",
  fillOpacity: 0.25,
  pointSize: 8,
  clampToGround: true,
  heightOffset: 0,
};

/** Runtime registry id for a project layer record; "asset:" avoids clashing with core/plugin ids. */
export function assetLayerRuntimeId(layerId: string): string {
  return `asset:${layerId}`;
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function asColor(value: unknown, fallback: string): Cesium.Color {
  const resolved = Cesium.Color.fromCssColorString(typeof value === "string" && value.trim() ? value : fallback);
  return resolved ?? Cesium.Color.fromCssColorString(fallback)!;
}

export function readVectorStyle(style: Record<string, unknown> | undefined): VectorStyle {
  const s = style ?? {};
  return {
    strokeColor: typeof s.strokeColor === "string" && s.strokeColor.trim() ? s.strokeColor : DEFAULT_VECTOR_STYLE.strokeColor,
    lineWidth: asNumber(s.lineWidth, DEFAULT_VECTOR_STYLE.lineWidth),
    fillColor: typeof s.fillColor === "string" && s.fillColor.trim() ? s.fillColor : DEFAULT_VECTOR_STYLE.fillColor,
    fillOpacity: asNumber(s.fillOpacity, DEFAULT_VECTOR_STYLE.fillOpacity),
    pointSize: asNumber(s.pointSize, DEFAULT_VECTOR_STYLE.pointSize),
    clampToGround: typeof s.clampToGround === "boolean" ? s.clampToGround : DEFAULT_VECTOR_STYLE.clampToGround,
    heightOffset: asNumber(s.heightOffset, DEFAULT_VECTOR_STYLE.heightOffset),
  };
}

/** One stored feature as returned by `GET /api/projects/:pid/layers/:lid/features`. */
export interface StoredFeature {
  type?: string;
  id?: unknown;
  geometry: StoredGeometry | null;
  properties?: Record<string, unknown> | null;
}

export interface StoredGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: StoredGeometry[];
}

type Position = number[];

function listPositions(value: unknown): Position[] {
  return Array.isArray(value) ? value.filter((p): p is Position => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number") : [];
}

function positionsFrom(ring: Position[], heightOffset: number, clamp: boolean): Cesium.Cartesian3[] {
  if (ring.length === 0) return [];
  const hasZ = ring.some((p) => p.length >= 3 && typeof p[2] === "number" && Number.isFinite(p[2]));
  const flattened: number[] = [];
  for (const p of ring) {
    flattened.push(p[0], p[1]);
    if (!clamp) flattened.push((hasZ ? (p[2] as number) : 0) + heightOffset);
  }
  return clamp ? Cesium.Cartesian3.fromDegreesArray(flattened) : Cesium.Cartesian3.fromDegreesArrayHeights(flattened);
}

function readableName(properties: Record<string, unknown> | null | undefined): string | undefined {
  if (!properties) return undefined;
  const name = properties.name ?? properties.NAME ?? properties.Name ?? properties.title ?? properties.名称;
  return typeof name === "string" || typeof name === "number" ? String(name) : undefined;
}

/**
 * Creates the runtime layer for one stored vector layer. Entities carry the
 * feature properties on `entity.properties` so hosts can show attributes after picking.
 */
export async function createVectorEntitiesLayer(
  ctx: LayerContext,
  record: AssetLayerRecord,
  label: string,
  fetchImpl: typeof fetch,
): Promise<Layer> {
  const source = record.source ?? {};
  const featuresUrl = typeof source.featuresUrl === "string" ? source.featuresUrl : undefined;
  if (!featuresUrl) throw new Error(`矢量图层 "${label}" 缺少 source.featuresUrl（无法加载要素）`);
  const style = readVectorStyle(record.style);
  const response = await fetchImpl(featuresUrl, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`加载矢量要素失败（HTTP ${response.status}）：${featuresUrl}`);
  const payload = (await response.json()) as { features?: StoredFeature[] };
  const features = Array.isArray(payload?.features) ? payload.features : [];
  const viewer = ctx.viewer;
  const entities: Cesium.Entity[] = [];

  const stroke = asColor(style.strokeColor, "#ffd166");
  const fill = asColor(style.fillColor, "#ffd166");
  const fillMaterial = fill.withAlpha(Math.max(0, Math.min(1, style.fillOpacity)));
  const clamp = style.clampToGround;
  const heightOffset = style.heightOffset;

  const addEntity = (options: Cesium.Entity.ConstructorOptions): Cesium.Entity => {
    const entity = viewer.entities.add(options);
    entity.show = true;
    entities.push(entity);
    return entity;
  };

  const emitGeometry = (geometry: StoredGeometry, properties: Record<string, unknown>, name: string | undefined, index: string): void => {
    if (!geometry || typeof geometry.type !== "string") return;
    const common = {
      name: name ?? label,
      properties: { ...properties, __layerId: record.id, __featureIndex: index },
    };
    const type = geometry.type;
    if (type === "GeometryCollection") {
      (geometry.geometries ?? []).forEach((child, childIndex) => emitGeometry(child, properties, name, `${index}.${childIndex}`));
      return;
    }
    switch (type) {
      case "Point": {
        const pos = listPositions([geometry.coordinates])[0];
        if (!pos) break;
        const position = clamp ? Cesium.Cartesian3.fromDegrees(pos[0], pos[1], (pos[2] ?? 0) + heightOffset) : Cesium.Cartesian3.fromDegrees(pos[0], pos[1], (pos[2] ?? 0) + heightOffset);
        addEntity({
          ...common,
          position,
          point: {
            pixelSize: style.pointSize,
            color: stroke,
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 1,
            heightReference: clamp ? Cesium.HeightReference.CLAMP_TO_GROUND : Cesium.HeightReference.NONE,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
        break;
      }
      case "MultiPoint": {
        const coords = Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
        listPositions(coords).forEach((pos, i) => {
          const position = Cesium.Cartesian3.fromDegrees(pos[0], pos[1], (pos[2] ?? 0) + heightOffset);
          addEntity({
            ...common,
            name: `${common.name} #${i + 1}`,
            position,
            point: {
              pixelSize: style.pointSize,
              color: stroke,
              outlineColor: Cesium.Color.WHITE,
              outlineWidth: 1,
              heightReference: clamp ? Cesium.HeightReference.CLAMP_TO_GROUND : Cesium.HeightReference.NONE,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          });
        });
        break;
      }
      case "LineString":
      case "MultiLineString": {
        const lines: Position[][] = type === "LineString" ? [listPositions(geometry.coordinates)] : (Array.isArray(geometry.coordinates) ? geometry.coordinates.map((line) => listPositions(line)) : []);
        lines.forEach((line, i) => {
          if (line.length < 2) return;
          addEntity({
            ...common,
            name: lines.length > 1 ? `${common.name} #${i + 1}` : common.name,
            polyline: {
              positions: positionsFrom(line, heightOffset, clamp),
              width: style.lineWidth,
              material: stroke,
              clampToGround: clamp,
              ...(clamp ? {} : { zIndex: 0 }),
            },
          });
        });
        break;
      }
      case "Polygon":
      case "MultiPolygon": {
        const polygons: Position[][][] = type === "Polygon" ? [Array.isArray(geometry.coordinates) ? geometry.coordinates.map((ring) => listPositions(ring)) : []] : Array.isArray(geometry.coordinates) ? geometry.coordinates.map((poly) => (Array.isArray(poly) ? poly.map((ring) => listPositions(ring)) : [])) : [];
        polygons.forEach((rings, i) => {
          const outer = rings[0];
          if (!outer || outer.length < 3) return;
          const holes = rings.slice(1).filter((ring) => ring.length >= 3);
          const hierarchy = new Cesium.PolygonHierarchy(
            positionsFrom(outer, heightOffset, clamp),
            holes.map((hole) => new Cesium.PolygonHierarchy(positionsFrom(hole, heightOffset, clamp))),
          );
          addEntity({
            ...common,
            name: polygons.length > 1 ? `${common.name} #${i + 1}` : common.name,
            polygon: {
              hierarchy,
              material: fillMaterial,
              fill: style.fillOpacity > 0,
              outline: true,
              outlineColor: stroke,
              ...(clamp ? {} : { height: heightOffset }),
            },
          });
        });
        break;
      }
      default:
        break;
    }
  };

  features.forEach((feature, featureIndex) => {
    if (!feature || !feature.geometry) return;
    const properties = feature.properties ?? {};
    const name = readableName(properties);
    emitGeometry(feature.geometry, properties, name, String(featureIndex));
  });

  let visible = true;
  return {
    setVisible(next: boolean) {
      visible = next;
      for (const entity of entities) entity.show = visible;
    },
    dispose() {
      for (const entity of entities) viewer.entities.remove(entity);
      entities.length = 0;
    },
  };
}

async function createTilesetLayer(ctx: LayerContext, record: AssetLayerRecord, label: string): Promise<Layer> {
  const url = typeof record.source?.url === "string" ? record.source.url : undefined;
  if (!url) throw new Error(`3D Tiles 图层 "${label}" 缺少 source.url`);
  const viewer = ctx.viewer;
  const tileset = await Cesium.Cesium3DTileset.fromUrl(url, { maximumScreenSpaceError: 16 });
  viewer.scene.primitives.add(tileset);
  const heightOffset = asNumber(record.params?.heightOffset, 0);
  if (heightOffset !== 0) {
    // Shift along the geocentric "up" of the tileset centre so the dataset clears the ground / water surface.
    const center = tileset.boundingSphere.center;
    const up = Cesium.Cartesian3.normalize(center, new Cesium.Cartesian3());
    const translation = Cesium.Cartesian3.multiplyByScalar(up, heightOffset, new Cesium.Cartesian3());
    tileset.modelMatrix = Cesium.Matrix4.multiply(tileset.modelMatrix, Cesium.Matrix4.fromTranslation(translation, new Cesium.Matrix4()), new Cesium.Matrix4());
  }
  let visible = true;
  return {
    setVisible(next: boolean) {
      visible = next;
      tileset.show = visible;
    },
    dispose() {
      if (!viewer.isDestroyed()) viewer.scene.primitives.remove(tileset);
    },
  };
}

/**
 * 创建 GLB 3D 模型图层。
 * 使用原生 Cesium.Model 加载；当 params.marine === true 时自动挂载海工着色器
 * 与 ctx.vessel 浮体接口，驱动水面的吃水白沫、接触阴影与船体倒影。
 */
async function createGlbLayer(ctx: LayerContext, record: AssetLayerRecord, label: string): Promise<Layer> {
  const url = typeof record.source?.url === "string" ? record.source.url : undefined;
  if (!url) throw new Error(`GLB 图层 "${label}" 缺少 source.url`);
  const params = record.params ?? {};
  const lon = asNumber(params.lon, 0);
  const lat = asNumber(params.lat, 0);
  const heightOffset = asNumber(params.height, 0);
  const hpr = new Cesium.HeadingPitchRoll(
    Cesium.Math.toRadians(asNumber(params.heading, 0)),
    Cesium.Math.toRadians(asNumber(params.pitch, 0)),
    Cesium.Math.toRadians(asNumber(params.roll, 0)),
  );
  const scale = asNumber(params.scale, 1);
  const scaleVec = new Cesium.Cartesian3(scale, scale, scale);
  const viewer = ctx.viewer;
  const scene = viewer.scene;
  const marine = params.marine === true;
  const currentWaterZ = (): number => ctx.hydrology?.waterZ?.() ?? 0.0;
  const isUnderwater = (): boolean => scene.camera.positionCartographic.height < currentWaterZ();

  // 海工浮体（marine=true）以实时海面 waterZ 为基准浮动，保证水位变化或潮汐安全基线抬升时吃水线恒贴海面。
  let lastWaterZ = marine ? currentWaterZ() : 0.0;
  const buildTransform = (z: number): { pos: Cesium.Cartesian3; matrix: Cesium.Matrix4 } => {
    const pos = Cesium.Cartesian3.fromDegrees(lon, lat, z);
    const ori = Cesium.Transforms.headingPitchRollQuaternion(pos, hpr);
    const matrix = Cesium.Matrix4.fromTranslationQuaternionRotationScale(pos, ori, scaleVec);
    return { pos, matrix };
  };
  let { pos: position, matrix: modelMatrix } = buildTransform(marine ? lastWaterZ + heightOffset : heightOffset);

  // 原生 Cesium.Model：避免 Entity model 被后加图元覆盖，并支持海工着色器与浮体交互。
  const marineShader = marine ? createMarineModelShader(ctx.repo.scene().site.origin) : null;
  const model = await Cesium.Model.fromGltfAsync({
    url,
    modelMatrix,
    customShader: marineShader?.shader,
    show: true,
  });
  scene.primitives.add(model);

  // 注册 ctx.vessel：点亮水面已有的吃水线动态拍浪白沫、接触阴影 AO 与波浪船体倒影。
  if (marine) {
    const axisMeters = (params.axisMeters as readonly [number, number, number] | undefined) ?? [50, 18, 0];
    const footprint = (params.footprint as readonly [number, number, number] | undefined) ?? [8, 36, 4];
    const colors = (params.colors as readonly [readonly [number, number, number], readonly [number, number, number], readonly [number, number, number]] | undefined)
      ?? [[0.18, 0.22, 0.26], [0.22, 0.26, 0.30], [0.42, 0.46, 0.50]];
    const worldToHull = new Cesium.Matrix4();
    // 连续船壳包围盒必须保持未缩放的模型单位：model.modelMatrix 已含 scale，切勿重复乘 scale。
    const hullLocal = Cesium.Matrix4.fromScale(new Cesium.Cartesian3(19.0, 6.4, 2.55));
    Cesium.Matrix4.setTranslation(hullLocal, new Cesium.Cartesian3(1.0, -0.05, -5.0 + 2.55), hullLocal);
    const syncHull = (): void => {
      Cesium.Matrix4.multiply(model.modelMatrix, hullLocal, worldToHull);
      Cesium.Matrix4.inverse(worldToHull, worldToHull);
    };
    syncHull();

    const vesselHandle = {
      position: () => (model.modelMatrix ? Cesium.Matrix4.getTranslation(model.modelMatrix, new Cesium.Cartesian3()) : null),
      localPoint: (point: Cesium.Cartesian3) => Cesium.Matrix4.multiplyByPoint(model.modelMatrix, point, new Cesium.Cartesian3()),
      shaftOccluder: () => (model.show ? worldToHull : null),
      surfaceProfile: () => (model.show ? { axisMeters, footprint, colors } : null),
    };
    ctx.vessel = vesselHandle;
    // 每帧同步海工着色器与浮体吃水高度：潮位、水色、时间、模型锚点与相机水上/水下状态。
    const tick = (): void => {
      if (!model.show) return;
      const wz = currentWaterZ();
      if (Math.abs(wz - lastWaterZ) > 1e-3) {
        lastWaterZ = wz;
        const next = buildTransform(wz + heightOffset);
        position = next.pos;
        model.modelMatrix = next.matrix;
        syncHull();
      }
      marineShader?.update(
        wz,
        ctx.hydrology?.waterColor?.() ?? [0.02, 0.195, 0.26],
        performance.now() * 0.001,
        position,
        !isUnderwater(),
      );
    };
    scene.preRender.addEventListener(tick);
    return {
      setVisible(next: boolean) {
        model.show = next;
      },
      dispose() {
        scene.preRender.removeEventListener(tick);
        if (!viewer.isDestroyed()) scene.primitives.remove(model);
        if (ctx.vessel === vesselHandle) ctx.vessel = null;
      },
    };
  }

  return {
    setVisible(next: boolean) {
      model.show = next;
    },
    dispose() {
      if (!viewer.isDestroyed()) scene.primitives.remove(model);
    },
  };
}

/**
 * Builds a LayerFactory for one stored project layer record. The runtime id is
 * `asset:<record.id>`; label defaults to the layer name.
 */
export function createAssetLayerFactory(record: AssetLayerRecord): LayerFactory {
  const label = record.name?.trim() || record.id;
  const type = record.type;
  const make = async (ctx: LayerContext): Promise<Layer> => {
    if (type === "vector") {
      const fetchImpl: typeof fetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : (fetch as typeof fetch);
      return createVectorEntitiesLayer(ctx, record, label, fetchImpl);
    }
    if (type === "tileset" || type === "3dgs") return createTilesetLayer(ctx, record, label);
    if (type === "glb") return createGlbLayer(ctx, record, label);
    throw new Error(`不支持的资产图层类型：${String(type)}`);
  };
  return {
    id: assetLayerRuntimeId(record.id),
    label,
    domain: "asset",
    defaultVisible: record.visible !== false,
    create: make,
  };
}
