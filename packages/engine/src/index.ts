/**
 * @dredge3d/engine — public entry point.
 *
 * Everything a host application or a plugin may import must be exported here.
 */
export { ENGINE_VERSION, OFFICIAL_LICENSE_PUBLIC_KEY, evaluatePlugins, satisfiesRange } from "./engine/plugins";
export { canonicalPayloadJson, encodePublicKey, verifyLicense } from "./engine/license";
export type { LicenseFile, LicensePayload, LicenseVerification } from "./engine/license";
export { assembleLayers } from "./engine/assemble";
export { CORE_LAYERS, createEngine } from "./engine/runtime";
export type { CreateEngineOptions, EngineHandle } from "./engine/runtime";
export { createMemoryRepository } from "./engine/repository";
export type { MemoryRepositoryInput } from "./engine/repository";
export type {
  CommandContribution,
  DredgePlugin,
  EvaluatePluginsOptions,
  PluginCommercial,
  PluginDiagnostic,
  PluginDiagnosticCode,
  PluginEvaluation,
  RegisteredPlugin,
  StudioPanelContribution,
} from "./engine/types";

export { resolveLayerOrder } from "./core/layerOrder";
export { LayerRegistry } from "./core/registry";
export type { LayerEntry } from "./core/registry";
export type {
  Layer,
  LayerDomain,
  LayerFactory,
  LayerPanel,
  LayerReadout,
  ProjectTimelineState,
  ServiceToken,
  TimelineLayer,
  TimelineStatus,
} from "./core/layer";
export type {
  LayerContext,
  EventBus,
  GroundSampler,
  MarineFloatProfile,
  SeaBedSource,
  SkyEnvironmentSource,
} from "./core/context";
export type { DikeRole, DikeSpec, EngineRepository, LonLat, ProjectManifest, TideConstituentSpec, TideTableSpec } from "./core/repo";
export type { SceneCamera, SceneContent, TourChapterSpec, ViewKey, ViewLayerSpec } from "./core/scene";
export { VIEW_KEYS } from "./core/scene";
export type { HydrologyService } from "./core/hydrology";
export type { TerrainService } from "./core/terrain";
export type { TimeService } from "./core/time";

// ── 平台无关的通用工具（插件可用的公共 API）──────────────────────────────
export type { CurrentProvider } from "./core/contracts";
export { debugHook, debugNote, debugRelease } from "./core/debug";
export { booleanField, enumField, numberField, panelDefaults, recordField } from "./core/defaultOverrides";
export {
  DIKE_BASE_H,
  DIKE_BASE_HALF,
  DIKE_CREST_HALF,
  bakeDikeBed,
  collapseDikeSegments,
  dikeBedGlsl,
} from "./core/dikeBed";
export type { DikeBedPack, DikeLine, DikeSeg } from "./core/dikeBed";
export { M_PER_DEG_LAT, metersPerDegLon } from "./core/geo";
export { createMarineModelShader } from "./core/marineModelShader";
export type { MarineModelShaderHandle } from "./core/marineModelShader";
export { SEA_LEVEL, bindSeaZ } from "./core/seaGlsl";
export { installTideTable, tideState, tideTick } from "./core/tide";
export { tideDeltaM } from "./core/tideMath";
export { FILL_DEPOSITION } from "./config";
export { highResolutionScale, resolutionScaleForQuality } from "./core/renderQuality";
export { computePhysicalSunLight } from "./core/sunLighting";
export type { PhysicalSunLight, PhysicalSunParams } from "./core/sunLighting";

export { atmosphereLayer } from "./layers/atmosphere";
export type { AtmosphereLayer } from "./layers/atmosphere";
export { cloudsLayer } from "./layers/clouds";
export { waterLayer } from "./layers/water";
export type { WaterLayer } from "./layers/water";
export type { WaterTunables } from "./layers/water/surface";
export type { UnderwaterTunables } from "./layers/water/underwater";
export type { SkyQuality } from "./layers/sky/skySystem";
export { SKY_CONTROLS, SKY_GROUPS, skyControl } from "./config/skyControls";
export type {
  SkyControl,
  SkyGroup,
  SkyRangeControl,
  SkyScope,
  SkySelectControl,
  SkyVisibleWhen,
} from "./config/skyControls";
export {
  COASTAL_SCENE_PRESETS, UNDERWATER_CONTROLS, WATER_CONTROLS, WATER_GROUPS,
  coastalScenePreset, waterControl,
} from "./config/waterControls";
export type {
  CoastalScenePreset, WaterColorControl, WaterControl, WaterGroup, WaterLevelControl,
  WaterRangeControl, WaterScope, WaterSelectControl, WaterVisibleWhen,
} from "./config/waterControls";
export {
  clearUnderwaterDefaults, clearWaterDefaults, readUnderwaterDefaults,
  readWaterDefaults, writeUnderwaterDefaults, writeWaterDefaults,
} from "./layers/water/defaultOverride";
export type { UnderwaterColorDefaults } from "./layers/water/defaultOverride";
export { DEFAULT_MAP_TUNABLES, MAP_PROVIDERS, clampMapTunables, mapLayer } from "./layers/map";
export type { MapLayer, MapLayerStatus, MapProviderDef, MapProviderId, MapTunables } from "./layers/map";

export { createAssetLayerFactory, assetLayerRuntimeId, readVectorStyle, DEFAULT_VECTOR_STYLE } from "./layers/assets";
export type { AssetLayerRecord, AssetLayerSource, AssetLayerType, StoredFeature, StoredGeometry, VectorStyle } from "./layers/assets";
