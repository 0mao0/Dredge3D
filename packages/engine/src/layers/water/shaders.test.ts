import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { siteClockIso } from "../../config";
import { dikeBedGlsl } from "../../core/dikeBed";
import { highResolutionScale, resolutionScaleForQuality } from "../../core/renderQuality";
import { VIEW_KEYS } from "../../core/scene";
import { makeWaterAxis } from "../../core/waterModel";
import { patchArcGisTilemapAvailability } from "../../core/arcgisTerrain";
import { FALLBACK_FLOOR_DEPTH } from "./fallbackFloor";
import { DEFAULT_MAP_TUNABLES, MAP_PROVIDERS, clampMapTunables } from "../map";
import { configureWaterFrame, WATER_RECT, WATER_SIZE, waterMeters, waterSagittaLift } from "./mesh";
import { waterFragment } from "./shaders";
import { UNDERWATER_SOURCE } from "./underwater";

describe("water shader assembly without dikes", () => {
  it("emits a no-op dikeBed instead of 1/0=Infinity for segCount=0", () => {
    const glsl = dikeBedGlsl(0);
    expect(glsl).not.toContain("Infinity");
    expect(glsl).not.toContain("NaN");
    expect(glsl).toContain("vec2 dikeBed(vec2 p, float wh)");
    expect(glsl).toContain("return vec2(-1e9, 1e9);");
    expect(glsl).not.toContain("texture(u_dikeTex");
  });

  it("keeps the SDF loop for real dike segments", () => {
    const glsl = dikeBedGlsl(3);
    expect(glsl).toContain("i < 3; i++");
    expect(glsl).not.toContain("Infinity");
    expect(glsl).toContain("texture(u_dikeTex, vec2(u + 0.16666667, 0.5))");
  });

  it("never embeds Infinity/NaN into the fragment source for dikeCount=0", () => {
    const src = waterFragment(0);
    expect(src).not.toContain("Infinity");
    expect(src).not.toContain("NaN");
    expect(src).toContain("dikeBed");
    expect(src).toContain("deepAlpha");
  });
});

describe("ocean solar time, mesh budget and render quality", () => {
  it("computes longitude-aware UTC time in siteClockIso while preserving UTC+8 fallback", () => {
    expect(siteClockIso("2026-04-20", 10)).toBe("2026-04-20T02:00:00Z");
    expect(siteClockIso("2026-04-20", 9, 135)).toBe("2026-04-20T00:00:00Z");
  });

  it("keeps 8m near-field grid resolution while bounding total water vertex count", () => {
    const axis = makeWaterAxis(0, 360_000, 180_000);
    expect(axis[0]).toBe(0);
    expect(axis[axis.length - 1]).toBe(360_000);
    expect(axis.length).toBeLessThan(260);
    const centerIdx = axis.indexOf(180_000);
    expect(centerIdx).toBeGreaterThan(0);
    expect(axis[centerIdx + 1] - axis[centerIdx]).toBe(8);
  });

  it("caps high-DPI render buffer pixels instead of multiplying past 4K", () => {
    const scale1080 = highResolutionScale(1920, 1080, 1);
    expect(scale1080).toBe(1.25);
    const scaleHighDpi = highResolutionScale(1920, 1080, 1.75);
    const pixelsHigh = 1920 * 1080 * 1.75 * 1.75 * scaleHighDpi * scaleHighDpi;
    expect(pixelsHigh).toBeLessThanOrEqual(3_850_000);
    const scaleMed = resolutionScaleForQuality("med", 1920, 1080, 1.75);
    expect(scaleMed).toBeLessThan(1.0);
  });

  it("keeps deep-water display encoding continuous across the underwater horizon and guards fallback floor depth", () => {
    expect(FALLBACK_FLOOR_DEPTH).toBe(8);
    expect(UNDERWATER_SOURCE).toContain("vec3 farCol = uwFarDisplay(color, waterPath, sunHeight);");
    expect(UNDERWATER_SOURCE).toContain("float surfTrans = clamp(max(transmittance.g, transmittance.b), 0.0, 1.0);");
    expect(UNDERWATER_SOURCE).toContain("return mix(farCol, surfCol, clamp(surfaceVis, 0.0, 1.0));");
  });

  it("includes mountain, beach, coast and offshore preset views", () => {
    expect(VIEW_KEYS).toEqual(expect.arrayContaining(["mountain", "beach", "coast", "offshore"]));
  });

  it("softens far-sea cloud reflections and avoids sampling downward -eye for horizon haze", () => {
    const src = waterFragment(0);
    expect(src).toContain("vec3 waterSoftEnvironment(vec3 direction, float rough)");
    expect(src).toContain("vec3 environment = waterSoftEnvironment(skyDir, farRough);");
    expect(src).not.toContain("waterEnvironment(normalize((czm_inverseView * vec4(-eye, 0.0)).xyz))");
    expect(src).toContain("vec3 horizonDir = normalize((czm_inverseView * vec4(-eye, 0.0)).xyz + u_upWC * 0.06);");
  });

  it("patches missing level-0 availability roots on ArcGIS terrain providers", () => {
    const added: Array<[number, number, number, number, number]> = [];
    const loaded = {
      _rootNodes: [] as unknown[],
      addAvailableTileRange(level: number, sx: number, sy: number, ex: number, ey: number) {
        added.push([level, sx, sy, ex, ey]);
        loaded._rootNodes.push({ level, x: sx, y: sy });
      },
    };
    const provider = {
      _tilesAvailabilityLoaded: loaded,
      _tilesAvailable: {
        _rootNodes: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
      },
    };
    expect(patchArcGisTilemapAvailability(provider)).toBe(true);
    expect(added).toEqual([
      [0, 0, 0, 0, 0],
      [0, 1, 0, 1, 0],
      [0, 0, 1, 0, 1],
      [0, 1, 1, 1, 1],
    ]);
    // 幂等：已有根节点时不再重复修补
    expect(patchArcGisTilemapAvailability(provider)).toBe(false);
    expect(patchArcGisTilemapAvailability(null)).toBe(false);
  });

  it("reanchors water frame and planar meters when switching regions", () => {
    const origin = { west: 133.062619, east: 135.337381, south: 17.604885, north: 19.595115 };
    configureWaterFrame(origin);
    const originRect = { ...WATER_RECT };
    const originSize = { x: WATER_SIZE.x, y: WATER_SIZE.y };

    // 切到青岛崂山区域：bounds 外扩 1.5 倍后应覆盖相机所在经纬度，且平面米坐标落在框内。
    configureWaterFrame({ west: 119.4, east: 121.8, south: 34.9, north: 37.3 });
    expect(WATER_RECT.west).toBeCloseTo(118.8, 5);
    expect(WATER_RECT.east).toBeCloseTo(122.4, 5);
    expect(WATER_RECT.south).toBeCloseTo(34.3, 5);
    expect(WATER_RECT.north).toBeCloseTo(37.9, 5);
    expect(WATER_SIZE.x).toBeGreaterThan(0);
    expect(WATER_SIZE.y).toBeGreaterThan(0);
    const [mx, my] = waterMeters(120.6, 36.1);
    expect(mx).toBeGreaterThan(0);
    expect(mx).toBeLessThan(WATER_SIZE.x);
    expect(my).toBeGreaterThan(0);
    expect(my).toBeLessThan(WATER_SIZE.y);

    // 恢复默认站点框，避免影响同文件后续断言。
    configureWaterFrame(origin);
    expect(WATER_RECT.west).toBeCloseTo(originRect.west, 5);
    expect(WATER_SIZE.x).toBeCloseTo(originSize.x, 3);
  });

  it("lifts far-field water vertices by spherical sagitta while keeping near-field negligible", () => {
    // 近区 8m 网格：抬升远小于 1mm，不影响近景波面精度。
    expect(waterSagittaLift(8, 8)).toBeLessThan(0.001);
    // 远区 8192m 网格：弦高下陷约 2.63m，补偿后应大于该值。
    expect(waterSagittaLift(8192, 8192)).toBeGreaterThan(2.63);
    expect(waterSagittaLift(8192, 8192)).toBeLessThan(3.5);
  });

  it("exposes fast domestic amap imagery and caps esri imagery zoom level", () => {
    const amap = MAP_PROVIDERS.find((p) => p.id === "amap-imagery");
    expect(amap).toBeDefined();
    expect(amap?.url).toContain("{s}");
    expect(amap?.subdomains?.length).toBeGreaterThan(1);
    const esri = MAP_PROVIDERS.find((p) => p.id === "esri-imagery");
    expect(esri?.maximumLevel).toBeLessThanOrEqual(16);
  });

  it("enables ground atmosphere and fog by default and clamps legacy map tunables", () => {
    expect(DEFAULT_MAP_TUNABLES.groundAtmosphere).toBe(true);
    expect(DEFAULT_MAP_TUNABLES.fogEnabled).toBe(true);
    expect(DEFAULT_MAP_TUNABLES.detailSse).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_MAP_TUNABLES.detailSse).toBeLessThanOrEqual(4);

    // 旧项目只保存了 provider/brightness，缺失的新字段应回退默认值。
    const legacy = clampMapTunables({ provider: "esri-imagery", brightness: 1 });
    expect(legacy.groundAtmosphere).toBe(true);
    expect(legacy.fogEnabled).toBe(true);
    expect(legacy.detailSse).toBe(DEFAULT_MAP_TUNABLES.detailSse);
    expect(legacy.atmoLightIntensity).toBe(DEFAULT_MAP_TUNABLES.atmoLightIntensity);

    const clamped = clampMapTunables({
      fogDensity: -1,
      detailSse: 99,
      atmoLightIntensity: 0,
      atmoSaturationShift: 2,
      atmoBrightnessShift: -2,
      opacity: 5,
      gamma: 0,
    });
    expect(clamped.fogDensity).toBe(0);
    expect(clamped.detailSse).toBe(4);
    expect(clamped.atmoLightIntensity).toBe(2);
    expect(clamped.atmoSaturationShift).toBe(0.5);
    expect(clamped.atmoBrightnessShift).toBe(-0.5);
    expect(clamped.opacity).toBe(1);
    expect(clamped.gamma).toBe(0.1);
  });

  it("smoothly fades ground haze instead of hard-cutting at 3 km", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/atmosphere.ts", import.meta.url)), "utf8");
    expect(src).not.toContain("fragDist < 3000.0");
    expect(src).toContain("smoothstep(600.0, 3500.0, fragDist)");
  });
});
