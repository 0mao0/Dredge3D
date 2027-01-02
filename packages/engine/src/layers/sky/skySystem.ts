import * as Cesium from "cesium";
import { siteClockIso } from "../../config";
import type { SceneContent } from "../../core/scene";
import { skyControl } from "../../config/skyControls";
import type { SkyEnvironmentSource } from "../../core/context";
import { clearSkyDefaults, readSkyDefaults, writeSkyDefaults } from "./defaultStore";
import { createSkyEnvironment } from "./environment";
import { generateCloudNoise, type CloudNoise } from "./noise";
import {
  createAtmosphereStage,
  DEFAULT_ATMOSPHERE,
  type AtmosphereParams,
} from "./atmosphere";
import {
  createCloudStages,
  CloudDynamics,
  DEFAULT_CLOUDS,
  type CloudParams,
} from "./clouds";
import { createCloudAccumulator, type CloudAccumulator } from "./accum";
import { bakeBrunetonLuts } from "./brunetonLuts";
import { createBrunetonStage } from "./brunetonSky";
import { createGodRayStages } from "./godRays";

export type SkyQuality = "low" | "med" | "high";

interface QualityPreset {
  textureScale: number;
  steps: number;
  lightSteps: number;
  primarySteps: number;
  atmoScale: number;
  /** 云影图：沿太阳向步进与缓冲比例。图只存整列光厚，低分辨率+双线性足够 */
  shadowSteps: number;
  shadowScale: number;
  /** 云光可见性指数 march 步数：0=回退固定 4 偏移（低档帧时优先） */
  cloudLightSteps: number;
}

/**
 * 画质档步长：按分 stage 帧时测量定的平衡点。
 * sky 散射场平滑，步进减半肉眼无差；云是 ALU 大户，步数与倍率一起收。
 * atmoScale＝散射缓冲倍率：1440p 下 0.5 倍把大气帧时降到 1/4。
 */
const QUALITY: Record<SkyQuality, QualityPreset> = {
  // 大气阶段直接输出整幅地景与卫片：中/高档必须保持 atmoScale=1.0 原生全分辨率避免卫片像素化，
  // 改以精炼散射步数（8/10 步）与半分辨率体积云（0.5/0.6）平衡帧率。
  low: { textureScale: 0.45, steps: 28, lightSteps: 3, primarySteps: 6, atmoScale: 0.75, shadowSteps: 5, shadowScale: 0.2, cloudLightSteps: 0 },
  med: { textureScale: 0.5, steps: 36, lightSteps: 4, primarySteps: 8, atmoScale: 1.0, shadowSteps: 8, shadowScale: 0.24, cloudLightSteps: 8 },
  high: { textureScale: 0.6, steps: 56, lightSteps: 8, primarySteps: 10, atmoScale: 1.0, shadowSteps: 12, shadowScale: 0.32, cloudLightSteps: 14 },
};

export interface SkySystem {
  /** 大气散射开关：只动散射 stage 与 Cesium 自带太阳，不碰体积云。 */
  showAtmosphere(visible: boolean): void;
  /** 体积云开关：只调云合成 alpha，不碰散射与太阳。 */
  showClouds(visible: boolean): void;
  setQuality(quality: SkyQuality): void;
  /** 设置当地时刻（北京时间小时数，如 14.7 = 14:42），太阳角度与散射随之变化 */
  setTimeOfDay(hourLocal: number): void;
  /** 云漂移速度（m/s，0–150）：0 静止，越大云团平移与细碎演变越快 */
  setCloudSpeed(mps: number): void;
  /** 云量 0..1：改变云团数量与蓝天破口，不改变云的整体透明度。 */
  setCloudCoverage(coverage: number): void;
  setSkyValue(scope: "clouds" | "atmosphere", key: string, value: number): void;
  getSkyValue(scope: "clouds" | "atmosphere", key: string): number;
  overwriteSkyParameters(): boolean;
  resetSkyParameters(): boolean;
  readonly params: { atmosphere: AtmosphereParams; clouds: CloudParams };
  /** 调试句柄：噪声图集画布 */
  readonly debug: { noise: CloudNoise };
  readonly environment: SkyEnvironmentSource;
  dispose(): void;
}

/**
 * 大气散射 + 体积云后处理系统。
 *
 * 阶段链：大气散射 -> 云影图（站点正交光厚贴图，旁路产物不上屏）
 *         -> 体积云（半分辨率，查影图做云际阴影） -> 云合成（全分辨率，
 *         查影图把云影投到地面，再叠加云）。
 * 链内 inputPreviousStageTexture=false：各 stage 按名字绑定所需缓冲，
 * 阴影图是旁路纹理，不能让大气把它的输出当场景色。
 * 太阳由散射着色器绘制，Cesium 自带太阳与天空盒保持隐藏。
 */
export function addSkySystem(
  viewer: Cesium.Viewer,
  isSeaOn: () => boolean,
  isUnderwater: () => number = () => 0,
  sceneContent: Pick<SceneContent, "site" | "demo">,
): SkySystem {
  const scene = viewer.scene;
  const noise: CloudNoise = generateCloudNoise();

  // Bruneton 预计算散射 spike：URL 显式开启才烘 LUT、才换 stage（默认关＝零回归）。
  // ?sky=bruneton 换散射核心；&lut=quick 降 LUT 档（headless 软件光栅用）。
  const urlQ = new URLSearchParams(window.location.search);
  const brunetonLuts = urlQ.get("sky") === "bruneton"
    ? bakeBrunetonLuts(urlQ.get("lut") === "quick")
    : null;

  const atmosphere: AtmosphereParams = { ...DEFAULT_ATMOSPHERE };
  const clouds: CloudParams = { ...DEFAULT_CLOUDS };
  let quality: SkyQuality = "med";
  let cloudQualityCustom = false;
  let atmoQualityCustom = false;
  const savedDefaults = readSkyDefaults();
  if (savedDefaults) {
    Object.assign(clouds, savedDefaults.clouds);
    Object.assign(atmosphere, savedDefaults.atmosphere);
    cloudQualityCustom = savedDefaults.cloudQualityCustom;
    atmoQualityCustom = savedDefaults.atmoQualityCustom;
  }

  // 云层是站点区域上空、以地心为球心的球壳，半径取站点处的地球半径。
  // 以下对象全部原地更新（跨区重锚时），保证已创建的 stage / 环境图 / 云动力学共享同一引用。
  const siteEcef = Cesium.Cartesian3.fromDegrees(sceneContent.site.origin.lon, sceneContent.site.origin.lat, 0);
  let siteRadius = Cesium.Cartesian3.magnitude(siteEcef);
  // 云底与壳顶由 CloudParams 动态提供，面板调节无需重建场景几何。
  const siteUp = Cesium.Cartesian3.normalize(siteEcef, new Cesium.Cartesian3());

  const enuToEcef = Cesium.Transforms.eastNorthUpToFixedFrame(siteEcef);
  const enuFromEcef = Cesium.Matrix4.inverse(enuToEcef, new Cesium.Matrix4());
  // 环境图采样原点（站点上方 4m）与重锚临时向量。
  const envOrigin = new Cesium.Cartesian3();
  const envScratch = new Cesium.Cartesian3();
  Cesium.Cartesian3.multiplyByScalar(siteUp, 4, envScratch);
  Cesium.Cartesian3.add(siteEcef, envScratch, envOrigin);
  // 当前天空锚点经度与用户设定的当地时刻（跨区重锚时按新经度换算真太阳时）。
  let anchorLon = sceneContent.site.origin.lon;
  let currentHourLocal = sceneContent.demo.hourLocal;

  const sunDirWC = (): Cesium.Cartesian3 => {
    // 与 Cesium 场景同源的太阳位置算法：ECI -> 伪固定坐标系
    const time = viewer.clock.currentTime;
    const sunPos = Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(
      time,
      new Cesium.Cartesian3(),
    );
    const temeToFixed = Cesium.Transforms.computeTemeToPseudoFixedMatrix(time, new Cesium.Matrix3());
    const fixed = Cesium.Matrix3.multiplyByVector(temeToFixed, sunPos, new Cesium.Cartesian3());
    return Cesium.Cartesian3.normalize(fixed, new Cesium.Cartesian3());
  };

  const dynamics = new CloudDynamics(clouds, sunDirWC, siteUp, atmosphere);
  const removeDynamics = scene.preRender.addEventListener(onPreRender);
  // 烘焙实例不带水下门：环境图必须永远是真实天空（水下抬头看到的斯涅尔窗从这里取色）。
  // 环境图仅为 256×128 模糊反射源，独立钳制步进与光深步数可削减 >85% 的周期性烘焙尖峰。
  const reflectionCloud = createCloudStages(noise, clouds, enuFromEcef, () => siteRadius, dynamics);
  let cloudsVisible = true;
  reflectionCloud.cloud.uniforms.uGlobalAlpha = () => cloudsVisible ? clouds.globalAlpha : 0;
  reflectionCloud.cloud.uniforms.uSteps = () => Math.min(clouds.steps, 24);
  reflectionCloud.cloud.uniforms.uLightSteps = () => 0;
  reflectionCloud.composite.destroy();
  const reflectionAtmosphere = createAtmosphereStage(atmosphere);
  reflectionAtmosphere.uniforms.uPrimarySteps = () => Math.min(atmosphere.primarySteps, 8);
  reflectionAtmosphere.uniforms.uLightSteps = () => Math.min(atmosphere.lightSteps, 3);
  // 环境图相机固定在站点上方 4 m，高度雾按该海拔计算，不跟随主相机；同时关闭地形重打光与微细节。
  reflectionAtmosphere.uniforms.uCameraHeight = () => 4.0;
  reflectionAtmosphere.uniforms.uTerrainRelight = () => 0.0;
  reflectionAtmosphere.uniforms.uTerrainDetail = () => 0.0;
  const camEnuScratch = new Cesium.Cartesian3();
  const camModEN: [number, number] = [0, 0];
  const enuEastTuple: [number, number, number] = [enuToEcef[0], enuToEcef[1], enuToEcef[2]];
  const enuNorthTuple: [number, number, number] = [enuToEcef[4], enuToEcef[5], enuToEcef[6]];
  atmosphere.cameraModEN = camModEN;
  atmosphere.enuEast = enuEastTuple;
  atmosphere.enuNorth = enuNorthTuple;
  const environment = createSkyEnvironment(
    scene, reflectionAtmosphere, reflectionCloud.cloud,
    envOrigin,
    siteUp,
    sunDirWC,
    isSeaOn,
    () => dynamics.physicalSunColor,
  );

  let composite: Cesium.PostProcessStageComposite | null = null;
  let atmosphereVisible = true;
  // 地面云影淡出：云层高机位淡出时地上不该留影，onPreRender 按相机海拔刷新
  let groundFade = 1.0;
  // 时间累积：帧号驱动 R2 抖动相位，accum 挂当前云阶段的乒乓累积器
  let frameNo = 0;
  let accum: CloudAccumulator | null = null;

  /**
   * 将天空/云层/环境图锚点原地重定位到新的经纬度：
   * 更新站点 ECEF、球壳半径、ENU 基、环境图原点，并按新经度换算当地真太阳时。
   */
  function reanchorSkyTo(lonDeg: number, latDeg: number): void {
    Cesium.Cartesian3.fromDegrees(lonDeg, latDeg, 0, Cesium.Ellipsoid.WGS84, siteEcef);
    siteRadius = Cesium.Cartesian3.magnitude(siteEcef);
    Cesium.Cartesian3.normalize(siteEcef, siteUp);
    Cesium.Transforms.eastNorthUpToFixedFrame(siteEcef, Cesium.Ellipsoid.WGS84, enuToEcef);
    Cesium.Matrix4.inverse(enuToEcef, enuFromEcef);
    enuEastTuple[0] = enuToEcef[0];
    enuEastTuple[1] = enuToEcef[1];
    enuEastTuple[2] = enuToEcef[2];
    enuNorthTuple[0] = enuToEcef[4];
    enuNorthTuple[1] = enuToEcef[5];
    enuNorthTuple[2] = enuToEcef[6];
    Cesium.Cartesian3.multiplyByScalar(siteUp, 4, envScratch);
    Cesium.Cartesian3.add(siteEcef, envScratch, envOrigin);
    anchorLon = lonDeg;
    viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
      siteClockIso(sceneContent.demo.date, Cesium.Math.clamp(currentHourLocal, 0, 24), anchorLon),
    );
    accum?.markDirty();
    environment.invalidate();
  }

  function onPreRender(): void {
    frameNo++;
    // 完全潜入水下时天空/云层全部被水面底面与水体光学遮蔽，直接硬关整条天空后处理链并跳过云累积，
    // 每帧省下 5 个全屏/半屏 Pass 与 FBO 切换开销；回到水线或水上时立即无感恢复。
    const fullUnderwater = isUnderwater() > 0.99;
    if (composite) composite.enabled = !fullUnderwater;
    if (fullUnderwater) return;
    const carto = viewer.camera.positionCartographic;
    const h = carto.height;
    // 跨区重锚：相机远离当前天空/云层锚点（>120km）且处于低空时，原地切换到当地 ENU 与真太阳时。
    if (h < 80_000 && Cesium.Cartesian3.distance(viewer.camera.positionWC, siteEcef) > 120_000) {
      reanchorSkyTo(Cesium.Math.toDegrees(carto.longitude), Cesium.Math.toDegrees(carto.latitude));
    }
    dynamics.update();
    // 地景雾霭高空衰减：120km 起线性淡出、320km 归零（近地区间完全不变）。
    // 机位再高，雾程＝整屏百公里级散射，会把贴地影像糊成纯蓝（11-15「高空全蓝」实证）。
    atmosphere.spaceFade = Cesium.Math.clamp(1 - (h - 120e3) / 200e3, 0, 1);
    // 高度雾按相机真实海拔计算（WGS84 椭球半径随纬度变化，不能用地心距减 6371km）。
    atmosphere.cameraHeight = h;
    // CPU 双精度求取相机在站点 ENU 平面上的坐标并取模，为 GPU 地形程序化微细节提供零抖动锁点。
    Cesium.Matrix4.multiplyByPoint(enuFromEcef, viewer.camera.positionWC, camEnuScratch);
    const wrap = 2048;
    camModEN[0] = ((camEnuScratch.x % wrap) + wrap) % wrap;
    camModEN[1] = ((camEnuScratch.y % wrap) + wrap) % wrap;
    groundFade = 1 - Cesium.Math.clamp(
      (h - clouds.fadeStart) / Math.max(clouds.fadeEnd - clouds.fadeStart, 1),
      0, 1,
    );
    accum?.preRender();
  }

  function build(): void {
    dispose();
    if (!atmosphereVisible && !cloudsVisible) {
      // 天与云都关：整条链摘除，不再留三段全屏透传。
      // 链是 add 进来的独立复合体，remove 掉不会让 canvas 失去输出（FXAA 照常收尾）。
      return;
    }
    const preset = QUALITY[quality];
    // 手动改过大气渲染参数就不再被画质档覆盖（与云的锁定同一套约定）
    if (!atmoQualityCustom) {
      atmosphere.primarySteps = preset.primarySteps;
      atmosphere.textureScale = preset.atmoScale;
    }
    // sky 的光深方向是平滑梯度，3 步已够收敛；未暴露到面板，恒随档位
    atmosphere.lightSteps = Math.min(preset.lightSteps, 3);
    if (!cloudQualityCustom) {
      clouds.steps = preset.steps;
      clouds.textureScale = preset.textureScale;
    }
    // 光可见性 march 步数恒随档位（未暴露到面板，与天空 lightSteps 同一约定）
    clouds.cloudLightSteps = preset.cloudLightSteps;

    const stages: Cesium.PostProcessStage[] = [];
    // 云合成始终引用大气输出；关大气但留云时保留一个原样透传 stage，
    // 否则 atmoBuffer 的命名引用失去目标并触发渲染错误。
    if (atmosphereVisible || cloudsVisible) {
      stages.push(
        brunetonLuts
          ? createBrunetonStage(atmosphere, brunetonLuts, isUnderwater)
          : createAtmosphereStage(atmosphere, isUnderwater),
      );
    }
    if (cloudsVisible) {
      const { shadow, cloud, composite: compositeStage2 } = createCloudStages(
        noise,
        clouds,
        enuFromEcef,
        () => siteRadius,
        dynamics,
        isUnderwater,
        {
          enuToEcef,
          shadow: {
            steps: preset.shadowSteps,
            scale: preset.shadowScale,
            groundFade: () => groundFade,
            // stage 不暴露输出纹理大小：按 textureScale×绘制缓冲现算纹素尺寸
            texel: () => new Cesium.Cartesian2(
              1 / Math.max(1, Math.floor(scene.drawingBufferWidth * preset.shadowScale)),
              1 / Math.max(1, Math.floor(scene.drawingBufferHeight * preset.shadowScale)),
            ),
          },
          // R2 低差异序列：任意连续多帧的抖动相位都铺得开，16 帧上下收敛
          jitterSeed: () => new Cesium.Cartesian2(
            (frameNo * 0.7548776662465527) % 1,
            (frameNo * 0.5698402909980532) % 1,
          ),
          // 累积未就绪（首帧）回退云阶段原样输出，不闪黑
          accumTexture: () => accum?.current() ?? (cloud as unknown as { outputTexture?: unknown }).outputTexture,
        },
      );
      accum = createCloudAccumulator(viewer, cloud, {
        baseRadius: () => siteRadius + clouds.baseHeight,
        topRadius: () => siteRadius + clouds.baseHeight + (clouds.cirrus > 0.001 ? Math.max(clouds.cloudThickness, 6700) : clouds.cloudThickness),
      });
      if (shadow) stages.push(shadow);
      stages.push(cloud, compositeStage2);
    }
    // 水下 god rays：链尾两个 stage（raymarch＋深度感知 gather）。
    // 每次 build 新建：composite dispose 会 destroy 链内 stage，旧实例不能复用。
    // 默认只由水体链积分带遮挡的光柱；旧低分辨率链仅保留作显式对照。
    if (urlQ.get("godray") === "1") {
      const godRays = createGodRayStages(
        isUnderwater,
        siteEcef,
        siteUp,
        () => viewer.clock.currentTime,
        () => new Cesium.Cartesian2(
          1 / Math.max(1, Math.floor(scene.drawingBufferWidth / 3)),
          1 / Math.max(1, Math.floor(scene.drawingBufferHeight / 3)),
        ),
        cloudsVisible ? "dredge3d_cloud_composite" : "dredge3d_atmosphere",
      );
      stages.push(godRays.shafts, godRays.composite);
    }
    composite = new Cesium.PostProcessStageComposite({
      name: "dredge3d_sky",
      stages,
      // 各 stage 按名绑定缓冲（大气/云/影图），不吃上一段输出——
      // 云影图是旁路纹理，链式输入会让大气把阴影图当场景色。
      inputPreviousStageTexture: false,
    });
    scene.postProcessStages.add(composite);
  }

  function dispose(): void {
    if (composite) {
      scene.postProcessStages.remove(composite); // 内部自动 destroy
      composite = null;
    }
    accum?.dispose();
    accum = null;
  }

  build();

  return {
    showAtmosphere(visible: boolean) {
      // 散射 stage 按可见性进出链；云 stage 继续独立工作。
      // 散射关时太阳退回 Cesium 自带的那颗。
      const changed = atmosphereVisible !== visible;
      atmosphereVisible = visible;
      atmosphere.show = visible;
      if (scene.sun) scene.sun.show = !visible;
      if (changed) build();
    },
    showClouds(visible: boolean) {
      // 云 stage 按可见性进出链：关云时 raymarch 与合成都不再跑，
      // 而不是 globalAlpha=0 的全屏透传。
      if (cloudsVisible === visible) return;
      cloudsVisible = visible;
      build();
    },
    setQuality(next: SkyQuality) {
      // 显式切换画质档（含 Studio 项目默认/恢复）：以档位预设为准，
      // 清掉之前手动改 steps / textureScale 留下的锁定标志。
      if (next === quality && !cloudQualityCustom && !atmoQualityCustom) return;
      quality = next;
      cloudQualityCustom = false;
      atmoQualityCustom = false;
      build();
    },
    setTimeOfDay(hourLocal: number) {
      // 基准日与经度时区统一走 config.siteClockIso，确保任何经度站点滑杆都与当地真太阳时一致。
      currentHourLocal = Cesium.Math.clamp(hourLocal, 0, 24);
      viewer.clock.currentTime = Cesium.JulianDate.fromIso8601(
        siteClockIso(sceneContent.demo.date, currentHourLocal, anchorLon),
      );
      accum?.markDirty();
    },
    setCloudSpeed(mps: number) {
      // windOffset 每帧从 params 现读，写回即生效，不用重建阶段。
      // 但 offset=speed×秒 是跳变的，云会瞬移，历史帧必须作废。
      clouds.windSpeed = Math.max(0, mps);
      accum?.markDirty();
    },
    setCloudCoverage(coverage: number) {
      if (!Number.isFinite(coverage)) return;
      clouds.coverage = Cesium.Math.clamp(coverage, 0, 1);
      accum?.markDirty();
    },
    setSkyValue(scope, key, value) {
      if (!Number.isFinite(value)) return;
      const control = skyControl(scope, key);
      if (!control) return;
      if (control.kind === "select" && !control.options.some((option) => option.value === value)) return;
      const next = control.kind === "range" ? Cesium.Math.clamp(value, control.min, control.max) : value;
      const target = (scope === "clouds" ? clouds : atmosphere) as unknown as Record<string, number | boolean | undefined>;
      const prev = Number(target[key]);
      // 值未变化时直接返回：避免启动回填参数时误触发整条后处理链重建或锁死画质档。
      if (Number.isFinite(prev) && Math.abs(prev - next) <= 1e-9) return;
      if (scope === "clouds") {
        if (key === "windBearing") dynamics.setWindBearing(next);
        else target[key] = next;
        if (key === "fadeStart") clouds.fadeEnd = Math.max(clouds.fadeEnd, next + 1000);
        if (key === "fadeEnd") clouds.fadeStart = Math.min(clouds.fadeStart, next - 1000);
        if (key === "steps" || key === "textureScale") cloudQualityCustom = true;
        accum?.markDirty();
        // 云影图开关决定 stage 进不进链，改了要重建
        if (key === "shadowMap" || key === "textureScale") build();
      } else {
        target[key] = next;
        if (key === "primarySteps" || key === "textureScale") atmoQualityCustom = true;
        // textureScale 是 stage 构造参数，改了要重建；primarySteps 走 uniform 回调即时生效
        if (key === "textureScale") build();
      }
    },
    getSkyValue(scope, key) {
      if (scope === "clouds" && key === "dbg") return clouds.dbg ?? 0;
      const source = scope === "clouds" ? clouds : atmosphere;
      return Number((source as unknown as Record<string, number | boolean | undefined>)[key]);
    },
    overwriteSkyParameters() {
      return writeSkyDefaults(clouds, atmosphere, cloudQualityCustom, atmoQualityCustom);
    },
    resetSkyParameters() {
      const atmosphereShow = atmosphere.show;
      Object.assign(clouds, DEFAULT_CLOUDS);
      delete clouds.dbg;
      Object.assign(atmosphere, DEFAULT_ATMOSPHERE);
      atmosphere.show = atmosphereShow;
      cloudQualityCustom = false;
      atmoQualityCustom = false;
      dynamics.setWindBearing(clouds.windBearing);
      build();
      return clearSkyDefaults();
    },
    params: { atmosphere, clouds },
    debug: { noise },
    environment,
    /** 最终拆卸与质量重建区分，重建主天空链不销毁共享环境贴图。 */
    dispose() { dispose(); removeDynamics(); environment.dispose(); },
  };
}
