/** 水面使用真实秒，工程进度仅决定潮位，工程夸张仅决定床面显示。 */
export class WaterClock {
  seconds = 0;
  private lastMs: number | null = null;

  /** 关闭和重新打开的首帧不累计，防止隐藏期间的时间跳跃。 */
  tick(nowMs: number, visible: boolean): number {
    if (!visible) { this.lastMs = null; return this.seconds; }
    if (this.lastMs !== null) this.seconds += Math.max(0, nowMs - this.lastMs) / 1000;
    this.lastMs = nowMs;
    return this.seconds;
  }
}

/**
 * 生成水面网格单轴坐标：近区（±512 m）保持 8 m 固定米制步长承接真实波浪顶点位移，
 * 向外按 1.22 倍渐增至最大 8192 m，严格覆盖边界且不生成重复坐标。
 * 相比原 ±1024 m / 1.18 倍档，总顶点数由 ~13.8 万降至 ~4.2 万，大幅降低网格重建开销。
 */
export function makeWaterAxis(min: number, max: number, focus: number): number[] {
  const center = Math.max(min, Math.min(max, focus));
  const positive: number[] = [], negative: number[] = [];
  for (const sign of [-1, 1]) {
    const side = sign < 0 ? negative : positive;
    let distance = 0, step = 8;
    while (true) {
      distance += step;
      const value = center + sign * distance;
      if (value <= min || value >= max) break;
      side.push(value);
      if (distance >= 512) step = Math.min(step * 1.22, 8192);
    }
  }
  return [...new Set([min, ...negative.reverse(), center, ...positive, max])];
}

const TRAINS = [
  { wavelength: 180, amplitude: 0.48, direction: 0.45, phase: 0.4 },
  { wavelength: 90, amplitude: 0.23, direction: 0.9, phase: 1.7 },
  { wavelength: 44, amplitude: 0.10, direction: -0.3, phase: 3.2 },
  { wavelength: 22, amplitude: 0.045, direction: 1.4, phase: 0.8 },
] as const;

/** CPU 参照波场，用于检验 GPU 共享参数及水位采样，输出真实米和无量纲斜率。 */
export function waterWaveSample(x: number, y: number, seconds: number) {
  let height = 0, dx = 0, dy = 0;
  for (const wave of TRAINS) {
    const k = 2 * Math.PI / wave.wavelength;
    const ex = Math.cos(wave.direction), ey = Math.sin(wave.direction);
    const phase = k * (ex * x + ey * y) - Math.sqrt(9.81 * k) * seconds + wave.phase;
    height += wave.amplitude * Math.sin(phase);
    dx += wave.amplitude * k * ex * Math.cos(phase);
    dy += wave.amplitude * k * ey * Math.cos(phase);
  }
  return { height, dx, dy };
}

/** VS/FS 从同一组波列生成，避免独立调参导致波峰与反光脱节。 */
export const WATER_WAVE_GLSL = /* glsl */ `
vec3 waterWave(vec2 p, float t) {
  vec3 h = vec3(0.0);
  ${TRAINS.map((w) => {
    const k = 2 * Math.PI / w.wavelength;
    return `{
    vec2 d = vec2(${Math.cos(w.direction).toFixed(9)}, ${Math.sin(w.direction).toFixed(9)});
    float a = dot(d, p) * ${k.toFixed(9)} - t * ${Math.sqrt(9.81 * k).toFixed(9)} + ${w.phase.toFixed(3)};
    h += vec3(sin(a), cos(a) * ${k.toFixed(9)} * d) * ${w.amplitude.toFixed(4)};
  }`;
  }).join("\n")}
  return h;
}
// 位移仅在高分辨率近区启用；法线包含窗口导数，与实际高度保持一致。
// 返回 vec4：xyz 同旧版（高度·win、斜率·win＋高度·窗导数），w＝窗口权重本身。
// 顶点、片元、水下三方都拿 w 去乘低通谱高·scale，共用同一窗口、无第二套公式。
vec4 waterSurface(vec2 p, vec2 focus, float t, float scale) {
  vec2 d = p - focus;
  float r = length(d);
  float q = clamp((r - 650.0) / 650.0, 0.0, 1.0);
  float win = 1.0 - q * q * (3.0 - 2.0 * q);
  vec2 dw = r > 0.001 ? -6.0 * q * (1.0 - q) / 650.0 * d / r : vec2(0.0);
  vec3 h = waterWave(p, t) * scale;
  return vec4(h.x * win, h.yz * win + h.x * dw, win);
}
`;
