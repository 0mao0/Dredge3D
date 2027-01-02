import * as Cesium from "cesium";
import type { LayerContext, SeaBedSource } from "../../core/context";
import { debugHook } from "../../core/debug";
import { SEA_LEVEL } from "../../core/seaGlsl";
import { WaterClock } from "../../core/waterModel";
import { attachSeaFft, FFT_L } from "../../core/seaFft";
import { bakeSeaNormalMap } from "../../core/seaSpectrum";
import { tideState, tideTick, tideTickExact, installTideDebug } from "../../core/tide";
import { collapseDikeSegments, bakeDikeBed } from "../../core/dikeBed";
import { buildWaterMesh, configureWaterFrame, waterMeters, WATER_RECT, WATER_SIZE } from "./mesh";
import { WATER_VERTEX, waterFragment } from "./shaders";

/** 水面可调参数（二级抽屉读写；全部落到材质 uniform，不重建几何）。 */
export interface WaterTunables {
  /** 绝对水位（吴淞 m）；null = 跟随实时/施工潮位。 */
  level: number | null;
  /** 真实米制波高倍率。 */
  waveScale: number;
  /** 反射上限（菲涅尔封顶）。 */
  fresCap: number;
  /** 透明度下限。 */
  alphaFloor: number;
  /** 水体色 RGB（0..1）。 */
  bodyColor: [number, number, number];
  /** 细节法线平铺米数。 */
  normalTile: number;
  /** FFT 活谱波场开关。 */
  fft: boolean;
  /** 谱低通高度顶点位移开关（需 fft 开；关＝退纯解析波，几何回到正弦波列）。 */
  fftDisp: boolean;
  /** 是否用真实天空环境图反射（关掉走解析天空）。 */
  env: boolean;
  /** 堤床 SDF（岸边水深与泡沫）开关。 */
  dikeBed: boolean;
  /** 床面高程图开关（关掉后不按床面切洞、不上浅滩青绿）。 */
  bed: boolean;
  /** 环境表面泡沫强度（0 = 关闭）。 */
  foam: number;
}

/** 为初建及重建的水面网格使用相同的顶点位移和材质设置。 */
export function createWaterAppearance(material: Cesium.Material): Cesium.MaterialAppearance {
  return new Cesium.MaterialAppearance({
    material, vertexShaderSource: WATER_VERTEX,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
    // 反射坐标系以椭球外法线为上；不能让 Cesium 随镜头俯仰翻转这条轴。
    faceForward: false,
    flat: true, translucent: true,
  });
}

/** 创建单层水面；几何、波场、天空纹理的更新分别限于各自职责。 */
export function createWaterSurface(ctx: LayerContext) {
  const viewer = ctx.viewer, scene = viewer.scene;
  const clock = new WaterClock();
  let visible = true, waveScale = 1, projectMs: number | null = null;
  let fftWanted = true, disposed = false, lastRecenter = 0;
  /** 谱顶点位移用户开关（水坞「谱顶点位移」）；与 FFT 活谱开关串联生效。 */
  let fftDispWanted = true;
  /** 位移门控唯一出口：FFT 句柄、活谱开关、用户开关三者同时为真才放行。 */
  function applyFftDisp() {
    material.uniforms.u_fftDisp = fft && fftWanted && fftDispWanted ? 1 : 0;
  }
  /** 手动水位（绝对高程）；null 时跟随潮位。 */
  let levelOverride: number | null = null;
  let envEnabled = true;
  /** 床面高程图：槽位来源 + 是否启用（抽屉里的「床面」开关）。 */
  let bedSource: SeaBedSource | null = null;
  let bedEnabled = true;
  /** 用户对围堤 SDF 的开关意图（跨区重锚到非默认站点时临时禁用，回到默认站点恢复）。 */
  let userDikeOn = true;
  const sceneContent = ctx.repo.scene();
  /** 默认站点范围（示例海域）：跨区重锚后回到该范围时恢复原水面框、围堤 SDF 与床面高程图。 */
  const originBounds = { ...sceneContent.site.bounds };
  /** 当前水面框是否仍锚定在默认站点（false＝已重锚到山区/海边/海上等外部区域）。 */
  let atOriginSite = true;
  const waterZ = () => (levelOverride ?? SEA_LEVEL + tideState.delta);
  /**
   * 对外生效水位：
   * - 手动锁定水位或存在工程床面（默认站点且已挂 bedSource）时，严格使用真实潮位/手动水位；
   * - 无工程床面的开阔海域（含纯海域 Demo 默认站点、及外部真实山海区），抬高安全基线，
   *   防止退潮或波谷穿破 z=0 椭球地球面 / ArcGIS 地形海面，露出大块 #0a4b60 死色底板或底图绿斑。
   */
  const effectiveWaterZ = (): number => {
    const base = waterZ();
    if (levelOverride !== null) return base;
    if (atOriginSite && bedSource !== null) return base;
    return Math.max(base, 1.65 * Math.max(waveScale, 0.5) + 0.6);
  };
  const focus = new Cesium.Cartesian2(...waterMeters(sceneContent.waveFocus.lon, sceneContent.waveFocus.lat));
  const segments = collapseDikeSegments(ctx.repo.dikes(), waterMeters);
  const dike = bakeDikeBed((scene as unknown as { context: unknown }).context, segments);
  const baked = bakeSeaNormalMap();
  const fft = attachSeaFft(scene, () => clock.seconds);
  const materials: Cesium.Material[] = [];
  const placeholder = document.createElement("canvas");
  placeholder.width = placeholder.height = 1;
  const hullEye = new Cesium.Cartesian3();
  const hullRow0 = new Cesium.Cartesian3(1, 0, 0);
  const hullRow1 = new Cesium.Cartesian3(0, 1, 0);
  const hullRow2 = new Cesium.Cartesian3(0, 0, 1);
  const hullAxis = new Cesium.Cartesian3(50, 18, 0);
  const hullBox = new Cesium.Cartesian3(8, 36, 4);
  const hullColor0 = new Cesium.Cartesian3(0.18, 0.22, 0.26);
  const hullColor1 = new Cesium.Cartesian3(0.22, 0.26, 0.30);
  const hullColor2 = new Cesium.Cartesian3(0.42, 0.46, 0.50);
  const material = new Cesium.Material({
    fabric: {
      uniforms: {
        u_mPerSt: WATER_SIZE, u_focus: focus, u_waveTime: 0, u_waveScale: 1,
        u_upWC: ctx.skyEnvironment?.up ?? Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromDegrees(sceneContent.site.origin.lon, sceneContent.site.origin.lat), new Cesium.Cartesian3()),
        // 清澈深海蓝青体色，保留开阔海域通透感；环境表面泡沫默认关闭以免低频噪声成灰斑。
        u_bodyColor: new Cesium.Cartesian3(0.012, 0.195, 0.295),
        u_fresCap: 0.68, u_alphaFloor: 0.36, u_seaZ: SEA_LEVEL, u_underwater: 0,
        u_foam: 0.0,
        u_nm: baked, u_fftOn: 0, u_normalTile: 512,
        u_texH: placeholder, u_fftDisp: 0,
        u_environment: placeholder, u_environmentOn: 0, u_sunMapReady: 0,
        u_sunColor: new Cesium.Cartesian3(1, 0.96, 0.88),
        u_rect: new Cesium.Cartesian4(WATER_RECT.west, WATER_RECT.south, WATER_RECT.east, WATER_RECT.north),
        u_hmap: placeholder,
        u_hBounds: new Cesium.Cartesian4(0, 0, 0.001, 0.001), u_hRange: new Cesium.Cartesian2(-30, -30),
        u_hullActive: 0, u_hullEye: hullEye, u_hullRow0: hullRow0, u_hullRow1: hullRow1, u_hullRow2: hullRow2,
        u_hullAxis: hullAxis, u_hullBox: hullBox,
        u_hullColor0: hullColor0, u_hullColor1: hullColor1, u_hullColor2: hullColor2,
        u_dikeTex: placeholder, u_dikeN: dike?.count ?? 0,
        u_dikeBox: dike?.box ?? new Cesium.Cartesian4(), u_exagg: ctx.exaggeration,
      },
      source: waterFragment(segments.length),
    },
    translucent: true,
  });
  materials.push(material);
  // 水位：潮位每帧热读，手动水位优先（同一条读出函数喂给片元与顶点）。
  {
    const table = (material as unknown as { _uniforms: Record<string, unknown> })._uniforms;
    const key = Object.keys(table).find((k) => k.startsWith("u_seaZ_"));
    if (key) table[key] = effectiveWaterZ;
  }
  if (dike) material.uniforms.u_dikeTex = dike.texture;
  if (fft) {
    fft.refreshBaked(baked);
    material.uniforms.u_nm = fft.texOut;
    material.uniforms.u_fftOn = 1;
    material.uniforms.u_normalTile = FFT_L;
    material.uniforms.u_texH = fft.texH;
    applyFftDisp();
  }
  const vertexUniforms = {
    /** Primitive uniform 读取协议要求值，不是回调。 */
    get u_seaZ() { return effectiveWaterZ(); },
    get u_waveTimeV() { return clock.seconds; },
    get u_waveScaleV() { return waveScale; },
    u_focusV: focus,
    u_sizeV: WATER_SIZE,
    // Cesium 只对材质源码做 uniform 改names（u_texH→u_texH_14），自定义顶点着色器
    // 里的同名声明保持原样；顶点侧必须按原名供给，否则 _setUniforms 抛 Unknown uniform。
    // 与 fabric 侧同源：值都从 material.uniforms 代理和 fft 句柄读，单一事实源。
    get u_texH() { return fft ? fft.texH : placeholder; },
    get u_fftDisp() { return material.uniforms.u_fftDisp as number; },
  };

  /**
   * 同一材质挂到唯一水面网格，替换时不会保留旧补丁。
   * 原始 Cesium.Geometry 无 worker 名称，使用同步创建；网格已通过行列三角预计算与顶点数收敛将单次重建压至毫秒级。
   */
  function createPrimitive(): Cesium.Primitive {
    const appearance = createWaterAppearance(material);
    (appearance as unknown as { uniforms: object }).uniforms = vertexUniforms;
    return scene.primitives.add(new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({ geometry: buildWaterMesh(focus) }),
      appearance, asynchronous: false, allowPicking: false, compressVertices: false, show: visible,
    }));
  }
  let primitive = createPrimitive();
  tideTick();
  installTideDebug();
  /**
   * 跨区重锚水面覆盖框：相机离开当前水面框（含 15% 内缩边距）时，
   * 在默认站点范围内恢复示例海域框，否则以相机为中心重建 ±1.2° 区域框，
   * 并同步更新材质 uniform、焦点、围堤 SDF、床面高程图与水面网格。
   */
  function reanchorWaterTo(camLon: number, camLat: number): void {
    const inOrigin = camLon >= originBounds.west && camLon <= originBounds.east
      && camLat >= originBounds.south && camLat <= originBounds.north;
    if (inOrigin) {
      configureWaterFrame(originBounds);
      atOriginSite = true;
    } else {
      configureWaterFrame({
        west: camLon - 1.2, east: camLon + 1.2,
        south: camLat - 1.2, north: camLat + 1.2,
      });
      atOriginSite = false;
    }
    material.uniforms.u_rect = new Cesium.Cartesian4(
      WATER_RECT.west, WATER_RECT.south, WATER_RECT.east, WATER_RECT.north,
    );
    const [fx, fy] = waterMeters(camLon, camLat);
    focus.x = Cesium.Math.clamp(fx, 0, WATER_SIZE.x);
    focus.y = Cesium.Math.clamp(fy, 0, WATER_SIZE.y);
    // 非默认站点禁用示例海域围堤 SDF 与床面高程图，回到默认站点恢复用户开关意图。
    material.uniforms.u_dikeN = atOriginSite && userDikeOn && dike ? dike.count : 0;
    applyBed();
    if (!ctx.skyEnvironment) {
      material.uniforms.u_upWC = Cesium.Cartesian3.normalize(
        Cesium.Cartesian3.fromDegrees(camLon, camLat), new Cesium.Cartesian3(),
      );
    }
    scene.primitives.remove(primitive);
    primitive = createPrimitive();
    lastRecenter = performance.now();
  }
  const removeUpdate = scene.preUpdate.addEventListener(() => {
    clock.tick(performance.now(), visible);
    if (projectMs === null) tideTick(); else tideTickExact(projectMs);
    material.uniforms.u_waveTime = clock.seconds;
    const environment = ctx.skyEnvironment;
    material.uniforms.u_sunMapReady = environment?.ready && environment.texture ? 1 : 0;
    if (environment?.ready && environment.texture) {
      material.uniforms.u_environment = environment.texture;
      material.uniforms.u_environmentOn = envEnabled ? 1 : 0;
    } else material.uniforms.u_environmentOn = 0;
    // 与天空/云层共享同一物理太阳光色，避免水面太阳波光色温割裂。
    const sunCol = material.uniforms.u_sunColor as Cesium.Cartesian3;
    const physSun = environment?.sunColor;
    if (physSun) {
      sunCol.x = physSun.x;
      sunCol.y = physSun.y;
      sunCol.z = physSun.z;
    } else {
      sunCol.x = 1;
      sunCol.y = 0.96;
      sunCol.z = 0.88;
    }
    const hull = ctx.vessel?.shaftOccluder?.() ?? null;
    material.uniforms.u_hullActive = hull ? 1 : 0;
    if (hull) {
      // 相机位置在 CPU 双精度下转换到浮体局部空间，GPU 只变换相机到片元的短向量防抖动。
      Cesium.Matrix4.multiplyByPoint(hull, viewer.camera.positionWC, hullEye);
      Cesium.Cartesian3.fromElements(hull[0], hull[4], hull[8], hullRow0);
      Cesium.Cartesian3.fromElements(hull[1], hull[5], hull[9], hullRow1);
      Cesium.Cartesian3.fromElements(hull[2], hull[6], hull[10], hullRow2);
      const profile = ctx.vessel?.surfaceProfile?.();
      if (profile) {
        Cesium.Cartesian3.fromElements(profile.axisMeters[0], profile.axisMeters[1], profile.axisMeters[2], hullAxis);
        Cesium.Cartesian3.fromElements(profile.footprint[0], profile.footprint[1], profile.footprint[2], hullBox);
        Cesium.Cartesian3.fromElements(profile.colors[0][0], profile.colors[0][1], profile.colors[0][2], hullColor0);
        Cesium.Cartesian3.fromElements(profile.colors[1][0], profile.colors[1][1], profile.colors[1][2], hullColor1);
        Cesium.Cartesian3.fromElements(profile.colors[2][0], profile.colors[2][1], profile.colors[2][2], hullColor2);
      }
    }
    if (!visible) return;
    const camera = viewer.camera.positionCartographic;
    const camLon = Cesium.Math.toDegrees(camera.longitude);
    const camLat = Cesium.Math.toDegrees(camera.latitude);
    // 跨区重锚：相机离开当前水面覆盖框（含 15% 内缩边距）且高度 <= 50km 时按所在区域重建水面框；
    // 飞行高速掠过中途加 450ms 冷却防抖（低空 < 1500m 降落目标区立即放行），避免单次 flyTo 连续同步重建多次网格。
    const now = performance.now();
    const marginX = (WATER_RECT.east - WATER_RECT.west) * 0.15;
    const marginY = (WATER_RECT.north - WATER_RECT.south) * 0.15;
    const outside = camLon < WATER_RECT.west + marginX || camLon > WATER_RECT.east - marginX
      || camLat < WATER_RECT.south + marginY || camLat > WATER_RECT.north - marginY;
    if (camera.height <= 50_000 && outside && (camera.height < 1500 || now - lastRecenter > 450)) {
      reanchorWaterTo(camLon, camLat);
      return;
    }
    // 高空（> 8 km）视角下 8 m 近区加密格已完全亚像素化，跳过无意义的网格重定位。
    if (camera.height > 8000) return;
    const [x, y] = waterMeters(camLon, camLat);
    const nextX = Cesium.Math.clamp(Math.round(x / 256) * 256, 0, WATER_SIZE.x);
    const nextY = Cesium.Math.clamp(Math.round(y / 256) * 256, 0, WATER_SIZE.y);
    if (Math.hypot(focus.x - nextX, focus.y - nextY) > 1024 && now - lastRecenter > 800) {
      focus.x = nextX;
      focus.y = nextY;
      scene.primitives.remove(primitive);
      primitive = createPrimitive();
      lastRecenter = now;
    }
  });
  /** 只修改稳定输出纹理的内容，切换不会销毁材质仍在引用的 GPU 资源。 */
  function setFft(on: boolean) {
    fftWanted = on;
    fft?.setEnabled(on && visible);
    if (!on) fft?.refreshBaked(baked);
    material.uniforms.u_fftOn = fft && on ? 1 : 0;
    material.uniforms.u_normalTile = fft && on ? FFT_L : 512;
    applyFftDisp();
  }
  /** 相机入水标记：网格水面整层让位给水下程序化天窗（shaders.ts u_underwater）。 */
  function setUnderwaterFlag(v: number) { material.uniforms.u_underwater = v; }
  debugHook("__seaFft", { fft, materials, baked, setFft });
  debugHook("__dikeBed", { segs: segments, pack: dike,
    /** 仅控制岸边 SDF 采样，不改变水面几何。 */
    setOn(on: boolean) { material.uniforms.u_dikeN = on && dike ? dike.count : 0; },
  });
  debugHook("waterLook", {
    materials,
    /** 波场、时钟和拓扑用于可复现的验收，工程夸张独立保存。 */
    get: () => ({ body: material.uniforms.u_bodyColor, fresCap: material.uniforms.u_fresCap,
      alphaFloor: material.uniforms.u_alphaFloor, waveScale, seconds: clock.seconds, focus: focus.clone(), topology: "single-grid" }),
    /** 保留原调色入口，仅改材质参数。 */
    set(strength = 1) {
      material.uniforms.u_fresCap = Cesium.Math.clamp(1 - 0.06 * strength, 0.3, 1);
      material.uniforms.u_alphaFloor = Cesium.Math.clamp(0.74 + 0.08 * strength, 0, 1);
    },
    /** 设置真实米制波高倍率，不触及地形、潮位或材质透明度。 */
    setWaveScale(scale: number) {
      if (!Number.isFinite(scale)) return;
      waveScale = Cesium.Math.clamp(scale, 0, 3);
      material.uniforms.u_waveScale = waveScale;
    },
    /** 兼容已有 RGB 现场调参入口。 */
    setRGB(r: number, g: number, b: number, cap = 0.94, floor = 0.82) {
      material.uniforms.u_bodyColor = new Cesium.Cartesian3(r, g, b);
      material.uniforms.u_fresCap = cap; material.uniforms.u_alphaFloor = floor;
    },
  });
  const bedRect = new Cesium.Cartesian4();
  /** 应用床面高程图：仅在默认站点且用户开启床面时生效，外部区域退回占位图避免示例海域地形错叠。 */
  const applyBed = () => {
    const bed = bedEnabled && atOriginSite ? bedSource : null;
    if (!bed) {
      // 没有床面 = 不切洞、不上浅滩青绿；这也是排查「水里留下陆地影子」的开关。
      material.uniforms.u_hmap = placeholder;
      material.uniforms.u_hBounds = new Cesium.Cartesian4(0, 0, 0.001, 0.001);
      material.uniforms.u_hRange = new Cesium.Cartesian2(-30, -30);
      return;
    }
    material.uniforms.u_hmap = bed.heightCanvas;
    const [x, y] = waterMeters(bed.bounds.west, bed.bounds.south);
    const [endX, endY] = waterMeters(bed.bounds.east, bed.bounds.north);
    Cesium.Cartesian4.fromElements(x, y, endX - x, endY - y, bedRect);
    material.uniforms.u_hBounds = new Cesium.Cartesian4(bed.bounds.west, bed.bounds.south, bed.bounds.east, bed.bounds.north);
    material.uniforms.u_hRange = new Cesium.Cartesian2(bed.hLo, bed.hHi);
  };
  const getParams = (): WaterTunables => {
    const body = material.uniforms.u_bodyColor as Cesium.Cartesian3;
    return {
      level: levelOverride,
      waveScale,
      fresCap: material.uniforms.u_fresCap as number,
      alphaFloor: material.uniforms.u_alphaFloor as number,
      bodyColor: [body.x, body.y, body.z],
      normalTile: material.uniforms.u_normalTile as number,
      fft: (material.uniforms.u_fftOn as number) > 0.5,
      fftDisp: (material.uniforms.u_fftDisp as number) > 0.5,
      env: envEnabled,
      dikeBed: (material.uniforms.u_dikeN as number) > 0,
      bed: bedEnabled,
      foam: material.uniforms.u_foam as number,
    };
  };
  /** 写回可调参数；全部只改 uniform，不重建几何，也不动潮位时间源。 */
  const setParams = (patch: Partial<WaterTunables>): WaterTunables => {
    if (patch.level !== undefined) {
      levelOverride = patch.level === null ? null : Cesium.Math.clamp(patch.level, -5, 10);
    }
    if (patch.waveScale !== undefined) {
      waveScale = Cesium.Math.clamp(patch.waveScale, 0, 3);
      material.uniforms.u_waveScale = waveScale;
    }
    if (patch.fresCap !== undefined) material.uniforms.u_fresCap = Cesium.Math.clamp(patch.fresCap, 0.3, 1);
    if (patch.alphaFloor !== undefined) material.uniforms.u_alphaFloor = Cesium.Math.clamp(patch.alphaFloor, 0, 1);
    if (patch.bodyColor) {
      const [r, g, b] = patch.bodyColor;
      material.uniforms.u_bodyColor = new Cesium.Cartesian3(
        Cesium.Math.clamp(r, 0, 1), Cesium.Math.clamp(g, 0, 1), Cesium.Math.clamp(b, 0, 1),
      );
    }
    if (patch.normalTile !== undefined) material.uniforms.u_normalTile = Cesium.Math.clamp(patch.normalTile, 16, 8192);
    if (patch.fft !== undefined) setFft(patch.fft);
    if (patch.fftDisp !== undefined) { fftDispWanted = patch.fftDisp; applyFftDisp(); }
    if (patch.env !== undefined) envEnabled = patch.env;
    if (patch.dikeBed !== undefined) {
      userDikeOn = patch.dikeBed;
      material.uniforms.u_dikeN = patch.dikeBed && dike && atOriginSite ? dike.count : 0;
    }
    if (patch.bed !== undefined) { bedEnabled = patch.bed; applyBed(); }
    if (patch.foam !== undefined) material.uniforms.u_foam = Cesium.Math.clamp(patch.foam, 0, 1);
    return getParams();
  };
  return {
    /** 当前水面高程（吴淞 m）：手动水位优先，否则实时/施工潮位。 */
    getWaterZ: effectiveWaterZ,
    /** 借用材质已上传的床面纹理，反射 pass 不重复上传或销毁共享资源。 */
    getReflectionBed() {
      if (!bedEnabled || !bedSource || !atOriginSite) return null;
      const tex = (material as unknown as { _textures?: { u_hmap?: { width: number; isDestroyed(): boolean } } })._textures?.u_hmap;
      if (!tex || tex.isDestroyed() || tex.width <= 1) return null;
      return { tex, rect: bedRect, range: material.uniforms.u_hRange as Cesium.Cartesian2, scale: ctx.exaggeration };
    },
    getParams,
    setParams,
    /** 与水面网格同源的波场快照：水下仰视后处理读它，确保波纹/相位/时钟与网格一致。
     *  tex 走 fft.texOut（活谱；关 FFT 时 refreshBaked 把烘焙写进同一张 GPU 纹理，不换绑）。
     *  无 fft 句柄时返回 null，水下自动落程序化回退——canvas 不能直接绑 PostProcessStage。 */
    getWaveSource: () => (fft ? {
      tex: fft.texOut,
      texH: fft.texH,
      tile: material.uniforms.u_normalTile as number,
      fftOn: material.uniforms.u_fftOn as number,
      fftDisp: material.uniforms.u_fftDisp as number,
      time: clock.seconds,
      scale: waveScale,
      focusX: focus.x,
      focusY: focus.y,
    } : null),
    /** 当前开关状态（hydrology.isOn 的事实源）。 */
    isVisible: () => visible,
    /** 相机入水标记（water.ts 每帧热更）：1＝网格水面让位程序化天窗。 */
    setUnderwaterFlag,
    /** 同时暂停隐藏水面的波场计算。 */
    setVisible(on: boolean) {
      visible = on;
      primitive.show = on;
      clock.tick(performance.now(), false);
      fft?.setEnabled(on && fftWanted);
    },
    /** 原始高程纹理和区间直接来自共享槽；传 null 表示泥面已隐藏，水面退回无床面。 */
    attachBed(bed: SeaBedSource | null) {
      bedSource = bed;
      applyBed();
    },
    /** 工程夸张只影响岸边可见水线，绝不放大海浪或重建水面。 */
    setExaggeration(scale: number) { material.uniforms.u_exagg = scale; },
    /** 项目时刻只控制潮汐，波浪按真实秒持续运动。 */
    setProjectTime(_progress: number, ms: number) { projectMs = ms; },
    /** 切回实时潮位时清除项目时间锁定。 */
    setTideMode(mode: "live" | "project") { if (mode === "live") projectMs = null; tideState.bucket = -1; },
    /** 先摘除消费者，再释放生产者；共享天空纹理不归水面所有。 */
    dispose() {
      if (disposed) return;
      disposed = true;
      removeUpdate();
      scene.primitives.remove(primitive);
      const internals = material as unknown as { _textures: Record<string, unknown> };
      for (const [key, texture] of Object.entries(internals._textures)) {
        // texH 与 texOut 同属 fft 句柄：材质先放手，fft.dispose 再释放，避免二次销毁。
        if (texture === ctx.skyEnvironment?.texture || texture === fft?.texOut || texture === fft?.texH) delete internals._textures[key];
      }
      material.destroy();
      fft?.dispose();
    },
  };
}
