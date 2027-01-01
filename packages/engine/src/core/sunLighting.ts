/**
 * 统一物理太阳光与天空环境光计算。
 *
 * 与 sky/glslCommon.ts 的 sunTransmittance 使用同一套大气常量（Rayleigh / Mie / 臭氧），
 * 让云层、水面太阳波光、地形重打光共享同一物理色温，避免各模块各自硬编码太阳颜色。
 */

/** 地球与大气半径（米），与 GLSL 常量保持一致。 */
const EARTH_RADIUS_M = 6371e3;
const ATMOSPHERE_RADIUS_M = 6471e3;
const H_RAYLEIGH_M = 8000;
const H_MIE_M = 1200;
const O3_CENTER_M = 25000;
const O3_SCALE_M = 15000;
const BETA_O3: readonly [number, number, number] = [0.45e-6, 2.26e-6, 0.024e-6];

/** 物理太阳光与天空环境光结果（线性空间，0..1 归一化色相）。 */
export interface PhysicalSunLight {
  /** 归一化太阳直射光色（高太阳近白，低太阳暖金）。 */
  sunColor: [number, number, number];
  /** 天空半球环境光色（暮光深靛蓝 → 晴空通透天蓝）。 */
  skyAmbient: [number, number, number];
  /** 日照强度因子：日落后平滑归零。 */
  dayFactor: number;
}

/** 大气散射参数子集（与 AtmosphereParams 兼容）。 */
export interface PhysicalSunParams {
  rayleighMul: number;
  rayleighBlue: number;
  mieMul: number;
  sunIntensity: number;
}

/** 平滑阶跃函数，与 GLSL smoothstep 语义一致。 */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / Math.max(edge1 - edge0, 1e-6)));
  return t * t * (3 - 2 * t);
}

/** 臭氧数密度剖面：以 25 km 为峰的高斯。 */
function ozoneDensity(h: number): number {
  const d = (h - O3_CENTER_M) / O3_SCALE_M;
  return Math.exp(-d * d);
}

/**
 * 计算站点海拔处的物理太阳透射色、天空环境光与日照因子。
 *
 * @param sunElevation 太阳高度角正弦值（dot(sunDir, up)）。
 * @param params 大气散射参数（Rayleigh/Mie 倍率与太阳强度）。
 * @returns 归一化太阳光色、天空环境光色与日照因子。
 */
export function computePhysicalSunLight(
  sunElevation: number,
  params: PhysicalSunParams,
): PhysicalSunLight {
  const dayFactor = smoothstep(-0.06, 0.08, sunElevation);
  // 低太阳时仍按极小正仰角积分，避免太阳落到地平线下时透射率归零导致色相丢失。
  const el = Math.min(1, Math.max(0.005, sunElevation));
  const horizontal = Math.sqrt(Math.max(0, 1 - el * el));

  // 站点位于地表 (0,0,R)，沿太阳方向积分到大气顶。
  const ro = [0, 0, EARTH_RADIUS_M] as const;
  const rd = [horizontal, 0, el] as const;
  const b = ro[2] * rd[2];
  const c = EARTH_RADIUS_M * EARTH_RADIUS_M - ATMOSPHERE_RADIUS_M * ATMOSPHERE_RADIUS_M;
  const disc = Math.max(0, b * b - c);
  const tMax = -b + Math.sqrt(disc);

  const betaR: [number, number, number] = [
    5.5e-6 * params.rayleighMul,
    13.0e-6 * params.rayleighMul,
    params.rayleighBlue * params.rayleighMul,
  ];
  const betaM = 8.0e-6 * params.mieMul;

  let odR = 0;
  let odM = 0;
  let odO = 0;
  const steps = 8;
  const seg = tMax / steps;
  for (let i = 0; i < steps; i++) {
    const t = seg * (i + 0.5);
    const px = ro[0] + rd[0] * t;
    const pz = ro[2] + rd[2] * t;
    const h = Math.max(Math.hypot(px, pz) - EARTH_RADIUS_M, 0);
    odR += Math.exp(-h / H_RAYLEIGH_M) * seg;
    odM += Math.exp(-h / H_MIE_M) * seg;
    odO += ozoneDensity(h) * seg;
  }

  const trans: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const tau = betaR[ch] * odR + betaM * 1.1 * odM + BETA_O3[ch] * odO;
    trans[ch] = Math.exp(-tau);
  }

  // 归一化色相：保留低太阳暖金，高太阳向中性白柔和收敛。
  const maxCh = Math.max(trans[0], trans[1], trans[2], 1e-6);
  const hue: [number, number, number] = [trans[0] / maxCh, trans[1] / maxCh, trans[2] / maxCh];
  const highSun = smoothstep(0.25, 0.75, sunElevation) * 0.65;
  const sunColor: [number, number, number] = [
    hue[0] + (1.0 - hue[0]) * highSun,
    hue[1] + (0.985 - hue[1]) * highSun,
    hue[2] + (0.96 - hue[2]) * highSun,
  ];

  // 天空环境光：夜间深靛蓝 → 白天通透天蓝。
  const dayAmb = smoothstep(-0.08, 0.35, sunElevation);
  const skyAmbient: [number, number, number] = [
    0.05 + (0.58 - 0.05) * dayAmb,
    0.07 + (0.74 - 0.07) * dayAmb,
    0.12 + (0.94 - 0.12) * dayAmb,
  ];

  return { sunColor, skyAmbient, dayFactor };
}
