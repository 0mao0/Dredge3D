import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { siteClockIso } from "../../config";
import { dikeBedGlsl } from "../../core/dikeBed";
import { highResolutionScale, resolutionScaleForQuality } from "../../core/renderQuality";
import { VIEW_KEYS } from "../../core/scene";
import { makeWaterAxis } from "../../core/waterModel";
import { patchArcGisTilemapAvailability } from "../../core/arcgisTerrain";
import { computePhysicalSunLight } from "../../core/sunLighting";
import { SKY_CONTROLS } from "../../config/skyControls";
import { COASTAL_SCENE_PRESETS, coastalScenePreset } from "../../config/waterControls";
import { SAND_GLSL } from "../../core/sandGlsl";
import { FALLBACK_FLOOR_DEPTH, fallbackSeabedOffset } from "./fallbackFloor";
import { CAUSTIC_CELLS, CAUSTIC_RES } from "./causticField";
import { clampUnderwaterAltitude } from "./underwaterCamera";
import { DEFAULT_MAP_TUNABLES, MAP_PROVIDERS, clampMapTunables } from "../map";
import { configureWaterFrame, WATER_RECT, WATER_SIZE, waterMeters, waterSagittaLift } from "./mesh";
import { WATER_VERTEX, waterFragment } from "./shaders";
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
    expect(UNDERWATER_SOURCE).toContain("vec3 uwEncodeLinear(vec3 lin)");
    expect(UNDERWATER_SOURCE).toContain("body = uwEncodeLinear(body * u_exposure * 1.08);");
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

  it("caps ArcGIS terrain requests above level 13 and keeps globe.preloadAncestors enabled for fast imagery", () => {
    const provider = {
      getTileDataAvailable: (_x: number, _y: number, level: number) => level <= 15,
    };
    patchArcGisTilemapAvailability(provider);
    expect(provider.getTileDataAvailable(0, 0, 5)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 10)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 13)).toBe(true);
    expect(provider.getTileDataAvailable(0, 0, 14)).toBe(false);
    expect(provider.getTileDataAvailable(0, 0, 17)).toBe(false);
    const runtimeSrc = readFileSync(fileURLToPath(new URL("../../engine/runtime.ts", import.meta.url)), "utf8");
    expect(runtimeSrc).toContain("globe.preloadAncestors = true;");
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
    expect(esri?.maximumLevel).toBeLessThanOrEqual(17);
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

  it("computes physical sun color: near-white at high sun, warm gold at low sun, dark after sunset", () => {
    const params = { rayleighMul: 0.82, rayleighBlue: 22.8e-6, mieMul: 0.9, sunIntensity: 16.5 };
    const high = computePhysicalSunLight(Math.sin((45 * Math.PI) / 180), params);
    expect(high.dayFactor).toBeGreaterThan(0.99);
    expect(high.sunColor[0]).toBeGreaterThan(0.95);
    expect(high.sunColor[1]).toBeGreaterThan(0.9);
    expect(high.sunColor[2]).toBeGreaterThan(0.88);

    const low = computePhysicalSunLight(Math.sin((3 * Math.PI) / 180), params);
    expect(low.sunColor[0]).toBeGreaterThan(low.sunColor[1]);
    expect(low.sunColor[1]).toBeGreaterThan(low.sunColor[2]);

    const night = computePhysicalSunLight(-0.1, params);
    expect(night.dayFactor).toBe(0);
  });

  it("exposes multi-scatter, height fog and terrain relight controls", () => {
    const keys = SKY_CONTROLS.filter((c) => c.scope === "atmosphere").map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(["multiScatter", "heightFogDensity", "heightFogFalloff", "terrainRelight"]));
  });

  it("adds earth shadow and multi-scatter to the shared atmosphere GLSL", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/glslCommon.ts", import.meta.url)), "utf8");
    expect(src).toContain("raySphere(p, sun, SKY_EARTH_R)");
    expect(src).toContain("sumMS");
    expect(src).toContain("multiScatter");
  });

  it("treats no-hit raySphere as sunlit and skips direct light inside earth umbra", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/glslCommon.ts", import.meta.url)), "utf8");
    // 无交时 raySphere 返回 (1e12, -1e12)，必须用「近根 > 远根」判可见，不能只判 x <= 0。
    expect(src).toContain("(tgSun.x > tgSun.y) || (tgSun.x <= 0.0)");
    // 直射累加必须位于 sunVisible 分支内，本影内直射项严格为 0。
    const guard = src.indexOf("if (sunVisible && tl.y > 0.0)");
    const direct = src.indexOf("sumR += atten * dR;");
    expect(guard).toBeGreaterThan(-1);
    expect(direct).toBeGreaterThan(guard);
  });

  it("computes height fog from camera altitude instead of geocentric radius", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/atmosphere.ts", import.meta.url)), "utf8");
    expect(src).toContain("uCameraHeight");
    expect(src).not.toContain("float h0 = max(length(ro) - SKY_EARTH_R, 0.0);");
    expect(src).toContain("float h0 = max(uCameraHeight, 0.0);");
  });

  it("reconstructs terrain normals in camera-relative coordinates to avoid float32 ECEF cancellation", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/atmosphere.ts", import.meta.url)), "utf8");
    expect(src).toContain("vec3 pC = rd * fragDist;");
    expect(src).not.toContain("ro + rd * fragDist");
    expect(src).not.toContain("ro + skyRayDir(");
  });

  it("excludes open sea and near 3D vessels from terrain relight while enabling UE terrain detail and valley AO", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/atmosphere.ts", import.meta.url)), "utf8");
    expect(src).toContain("float seaExclude = smoothstep(3.8, 12.0, h1);");
    expect(src).toContain("float nearVesselExclude =");
    expect(src).toContain("float landMask = seaExclude * nearVesselExclude");
    expect(src).toContain("uniform vec2 uCamModEN;");
    expect(src).toContain("float valleyAO =");
    expect(src).toContain("uTerrainDetail");
  });

  it("fades and clips deep underwater hulls above water without inverted smoothstep UB", () => {
    const src = readFileSync(fileURLToPath(new URL("../../core/marineModelShader.ts", import.meta.url)), "utf8");
    expect(src).toContain("u_camAboveWater");
    expect(src).not.toContain("smoothstep(-0.65, -3.5");
    expect(src).toContain("if (u_camAboveWater > 0.5 && relH < -2.4) discard;");
    expect(src).toContain("smoothstep(-2.4, -0.45, relH)");
    expect(src).toContain("material.emissive *= (1.0 - deepMask * 0.92);");
  });

  it("does not double-scale hullLocal in marine GLB layers", () => {
    const src = readFileSync(fileURLToPath(new URL("../assets.ts", import.meta.url)), "utf8");
    expect(src).toContain("new Cesium.Cartesian3(19.0, 6.4, 2.55)");
    expect(src).not.toContain("19.0 * scale");
  });

  it("enforces anti-globe-clipping waterZ safety floor whenever no engineering seabed is attached", () => {
    const src = readFileSync(fileURLToPath(new URL("./surface.ts", import.meta.url)), "utf8");
    expect(src).toContain("if (atOriginSite && bedSource !== null) return base;");
    expect(src).not.toContain("if (atOriginSite || levelOverride !== null) return base;");
  });

  it("softens far-sea cloud shadows with distance fade and cool sky tint", () => {
    const src = readFileSync(fileURLToPath(new URL("../sky/clouds.ts", import.meta.url)), "utf8");
    expect(src).toContain("float shadowDistFade = 1.0 - smoothstep(3200.0, 12000.0, fragDist);");
    expect(src).toContain("vec3 shadowTint = mix(vec3(0.76, 0.84, 0.94), vec3(1.0), exp(-od * 0.85));");
  });

  it("implements dual-mechanism sky Tyndall crepuscular rays with panel control", () => {
    const cloudSrc = readFileSync(fileURLToPath(new URL("../sky/clouds.ts", import.meta.url)), "utf8");
    expect(cloudSrc).toContain("uniform float uTyndallStrength;");
    expect(cloudSrc).toContain("float tyndallPhase(float mu)");
    expect(cloudSrc).toContain("const int VOL_STEPS = 18;");
    expect(cloudSrc).toContain("const int RAD_STEPS = 16;");
    const ctrlSrc = readFileSync(fileURLToPath(new URL("../../config/skyControls.ts", import.meta.url)), "utf8");
    expect(ctrlSrc).toContain('"tyndallStrength"');
  });

  it("renders caustic-driven 20-step underwater light shafts and hollow refractive bubbles", () => {
    expect(UNDERWATER_SOURCE).toContain("const int STEPS = 20;");
    expect(UNDERWATER_SOURCE).toContain("vec3 depthSpec = exp(-UW_K_EXT * u_abs * depthAtP * 0.78);");
    expect(UNDERWATER_SOURCE).toContain("void uwApplyBubblesAndSnow(");
    expect(UNDERWATER_SOURCE).toContain("vec3 tirRim =");
    expect(UNDERWATER_SOURCE).toContain("float specPrimary =");
    expect(UNDERWATER_SOURCE).toContain("float oblate =");
  });

  it("shapes big-wave crests asymmetrically and renders three-band whitecaps instead of blurry foam blobs", () => {
    const frag = waterFragment(0);
    expect(WATER_VERTEX).toContain("waterShapeHeight(rawH, u_waveScaleV)");
    expect(frag).toContain("waterShapeHeight(wave.x + fftHeightRaw(p) * wave.w * u_waveScale, u_waveScale)");
    expect(frag).toContain("float bigWave = smoothstep(1.05, 1.85, u_waveScale);");
    expect(frag).toContain("float siltHint = smoothstep(0.08, 0.24, body.r);");
    expect(frag).toContain("vec2 q = mod((wf * p) * vec2(0.42, 1.85), 2048.0);");
  });

  it("defines distinct Chongming (yellow-blue silt big waves) and Hainan (sky-blue beach sand calm waves) coastal scenes", () => {
    expect(VIEW_KEYS).toContain("chongming");
    expect(VIEW_KEYS).toContain("hainan");
    expect(SAND_GLSL).toContain("vec3 uwBedSedimentTyped(vec2 p, float depth, float mudMix)");

    const cm = coastalScenePreset("chongming");
    const hn = coastalScenePreset("hainan");
    expect(cm).toBe(COASTAL_SCENE_PRESETS.chongming);
    expect(hn).toBe(COASTAL_SCENE_PRESETS.hainan);
    expect(coastalScenePreset("sea")).toBeUndefined();

    // 崇明岛：泥沙黄蓝大浪；海南岛：天蓝海砂小浪
    expect(cm!.water.waveScale).toBeGreaterThan(1.8);
    expect(cm!.water.bodyColor[0]).toBeGreaterThan(cm!.water.bodyColor[2]);
    expect(cm!.sediment).toBe(1.0);

    expect(hn!.water.waveScale).toBeLessThan(0.6);
    expect(hn!.water.bodyColor[2]).toBeGreaterThan(hn!.water.bodyColor[0] * 10);
    expect(hn!.sediment).toBe(0.0);
  });

  it("enhances underwater lighting with dual-scale god rays, chromatic caustics, and warm-near/blue-far depth gradient", () => {
    expect(UNDERWATER_SOURCE).toContain("float macroCurtain =");
    expect(UNDERWATER_SOURCE).toContain("float topGlow = 1.0 + 0.65 * exp(-depthAtP * 0.45);");
    expect(UNDERWATER_SOURCE).toContain("vec3 uwSeabedCausticsGain(");
    expect(UNDERWATER_SOURCE).toContain("vec3 effectiveExt = kExt * mix(vec3(0.46, 0.78, 0.88), vec3(1.0), smoothstep(2.0, 14.0, rayLen));");
  });

  it("sculpts bounded 3D seabed dunes and attaches native seagrass, coastal rocks, and mullet fish schools", () => {
    let minH = Infinity;
    let maxH = -Infinity;
    for (let x = -120; x <= 120; x += 8) {
      for (let y = -120; y <= 120; y += 8) {
        const h = fallbackSeabedOffset(x, y);
        minH = Math.min(minH, h);
        maxH = Math.max(maxH, h);
      }
    }
    // 起伏明显且严格保持在水面下方安全距离内（不穿出水面）
    expect(maxH - minH).toBeGreaterThan(2.0);
    expect(maxH).toBeLessThan(FALLBACK_FLOOR_DEPTH - 3.5);
    expect(minH).toBeGreaterThanOrEqual(-1.2);

    const ecoSrc = readFileSync(fileURLToPath(new URL("./underwaterEcology.ts", import.meta.url)), "utf8");
    expect(ecoSrc).toContain('grassPrim.id = "uw-seagrass"');
    expect(ecoSrc).toContain('rockPrim.id = "uw-rocks"');
    expect(ecoSrc).toContain("prim.id = `uw-fish-${idx}`");
    expect(ecoSrc).toContain("vec3 sss =");
  });

  it("eliminates double-gamma hazy washout by decoding scene color into linear space before single sRGB encode", () => {
    expect(UNDERWATER_SOURCE).toContain("vec3 origLin = pow(max(origTex.rgb, vec3(0.0)), vec3(2.2));");
    expect(UNDERWATER_SOURCE).toContain("vec3 uwEncodeLinear(vec3 lin)");
    expect(UNDERWATER_SOURCE).not.toContain("uwFarDisplay(");
    expect(UNDERWATER_SOURCE).not.toContain("uwSurfaceDisplay(");
    expect(UNDERWATER_SOURCE).toContain("const float UW_VEIL = 0.09;");
  });

  it("clamps underwater camera altitude below surface ceiling unless explicitly surfacing", () => {
    // 常规拖拽/滚轮时严禁冲出海面（顶棚 = waterZ - 0.45）
    expect(clampUnderwaterAltitude(3.5, 2.25, -5.75, false)).toBeCloseTo(1.8, 3);
    // 严禁钻入海底下方（底棚 = bedZ + 0.9）
    expect(clampUnderwaterAltitude(-9.0, 2.25, -5.75, false)).toBeCloseTo(-4.85, 3);
    // 主动上浮破水模式允许越过水面
    expect(clampUnderwaterAltitude(3.5, 2.25, -5.75, true)).toBeCloseTo(3.5, 3);
  });

  it("keeps full-resolution imagery output while disabling sky stages underwater and budgeting caustic splatting", () => {
    expect(CAUSTIC_RES).toBe(512);
    expect(CAUSTIC_CELLS).toBe(192);

    const skySrc = readFileSync(fileURLToPath(new URL("../sky/skySystem.ts", import.meta.url)), "utf8");
    expect(skySrc).toContain("med: { textureScale: 0.5, steps: 36, lightSteps: 4, primarySteps: 8, atmoScale: 1.0");
    expect(skySrc).toContain("const fullUnderwater = isUnderwater() > 0.99;");
    expect(skySrc).toContain("if (composite) composite.enabled = !fullUnderwater;");
  });

  it("renders un-darkened emission seabed, cross-wave liquid underside, and near-clear volumetric shafts", () => {
    const floorSrc = readFileSync(fileURLToPath(new URL("./fallbackFloor.ts", import.meta.url)), "utf8");
    expect(floorSrc).toContain("m.diffuse = vec3(0.0);");
    expect(floorSrc).toContain("m.emission = alb * (amb + direct) * u_light;");

    expect(UNDERWATER_SOURCE).toContain("vec2 uwLiquidCrossGrad(vec2 pSurf, float t, float tSurf)");
    expect(UNDERWATER_SOURCE).toContain("float nearClear = smoothstep(1.5, 6.8, h);");
    expect(UNDERWATER_SOURCE).toContain("float mercurySpec =");
  });

  it("avoids nested FXC unroll explosion in underwater shader loops", () => {
    expect(UNDERWATER_SOURCE).toContain("int uwDynCap(int n)");
    expect(UNDERWATER_SOURCE).toContain("int wetSteps = limit > 0.0 ? uwDynCap(12) : 0;");
    expect(UNDERWATER_SOURCE).toContain("int biSteps = foundExit ? uwDynCap(4) : 0;");
    expect(UNDERWATER_SOURCE).toContain("int stepLimit = uwDynCap(STEPS);");
    expect(UNDERWATER_SOURCE).toContain("int bLayerCount = uwDynCap(3);");
    expect(UNDERWATER_SOURCE).toContain("float uwSurfaceHeightOnly(vec2 pEnu, float t)");
  });

  it("disables Cesium faceForward on underwater seabed/ecology and renders chromatic sky-lens underside", () => {
    const floorSrc = readFileSync(fileURLToPath(new URL("./fallbackFloor.ts", import.meta.url)), "utf8");
    const ecoSrc = readFileSync(fileURLToPath(new URL("./underwaterEcology.ts", import.meta.url)), "utf8");
    expect(floorSrc).toContain("faceForward: false,");
    expect((ecoSrc.match(/faceForward:\s*false,/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(UNDERWATER_SOURCE).toContain("vec2 uwSkyEnvUV(vec3 dir)");
    expect(UNDERWATER_SOURCE).toContain("float elevGate = smoothstep(0.05, 0.36, rdENU.z);");
    expect(UNDERWATER_SOURCE).toContain("float lensEdge = smoothstep(0.45, 0.02, max(k, 0.0));");
  });
});
