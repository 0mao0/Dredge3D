/**
 * 焦散专用双波段波谱：参考 open-water 的 141m 长涌与 17m 风浪。
 * 与主水面 356m FFT 解耦，输出带 mip 的有符号坡度纹理供光子折射使用。
 */
import * as Cesium from "cesium";
import { FFT_STAGE_FS } from "../../core/seaFft";
import { debugHook, debugRelease } from "../../core/debug";

export const CAUSTIC_WAVE_RES = 256;
export const CAUSTIC_WAVE_PERIODS = [141, 17] as const;
const CAUSTIC_WAVE_GAIN = 0.5 * 0.85;

export const CAUSTIC_WAVE_SPECTRUM_FS = /* glsl */ `
uniform float u_t;
uniform float u_gain;
uniform float u_dk;
uniform float u_band;
uniform float u_prevPeriod;
const float TAU = 6.28318530718;

float waveHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 waveGauss(ivec2 c) {
  float u1 = max(waveHash(vec2(c) + vec2(127.1, 311.7)), 1e-5);
  float u2 = waveHash(vec2(c) + vec2(269.5, 183.3));
  float r = sqrt(-2.0 * log(u1));
  float a = TAU * u2;
  return vec2(r * cos(a), r * sin(a));
}
vec2 waveCmul(vec2 a, vec2 b) {
  return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}
float fade(float x) {
  x = clamp(x, 0.0, 1.0);
  return x * x * (3.0 - 2.0 * x);
}
float lobe(float direction, float angle, float spread) {
  float d = acos(cos(direction - angle));
  return exp(-0.5 * pow(d / spread, 2.0)) / (spread * sqrt(TAU));
}
float specAmp(vec2 k) {
  float kk = length(k);
  if (kk < 1e-6 || kk > 108.0 * u_dk) return 0.0;
  float direction = atan(k.x, k.y);
  float swellLog = log(kk / 0.265) / 0.44;
  float swell = 0.006 * exp(-(swellLog * swellLog)) * lobe(direction, -2.85, 0.29);
  float wind = 0.0066 * exp(-pow(0.49 / kk, 2.0)) * pow(kk + 0.6, -0.085)
    * lobe(direction, -2.25, 0.53 + 0.46 * kk / (kk + 9.0));
  float crossSea = 0.002 * exp(-pow(0.95 / kk, 2.0)) * lobe(direction, 1.7, 0.85);
  float high = 1.0 - fade((kk / u_dk - 72.0) / 36.0);
  float low = 1.0;
  if (u_band > 0.5) low = fade((kk * u_prevPeriod / TAU - 72.0) / 36.0);
  float power = (swell + wind + crossSea) * high * low * exp(-pow(kk / 280.0, 2.0));
  if (power < 1e-12) return 0.0;
  return sqrt(max(power, 0.0)) / (kk * kk);
}
float kOf(int i) {
  return float(i < 128 ? i : i - 256) * u_dk;
}
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  vec2 k = vec2(kOf(ij.x), kOf(ij.y));
  float kk = max(length(k), 1e-6);
  vec2 h0 = specAmp(k) * u_dk * u_gain * waveGauss(ij);
  ivec2 m = ivec2((256 - ij.x) % 256, (256 - ij.y) % 256);
  vec2 hm = specAmp(-k) * u_dk * u_gain * waveGauss(m);
  float omega = sqrt(9.81 * kk + 0.000074 * kk * kk * kk);
  vec2 e = vec2(cos(omega * u_t), -sin(omega * u_t));
  vec2 ht = waveCmul(h0, e) + waveCmul(vec2(hm.x, -hm.y), vec2(e.x, -e.y));
  out_FragColor = vec4(ht, 0.0, 0.0);
}
`;

export const CAUSTIC_WAVE_SLOPE_FS = /* glsl */ `
uniform sampler2D u_in;
uniform float u_dx;
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  ivec2 xp = ivec2((ij.x + 1) % 256, ij.y);
  ivec2 xn = ivec2((ij.x + 255) % 256, ij.y);
  ivec2 zp = ivec2(ij.x, (ij.y + 1) % 256);
  ivec2 zn = ivec2(ij.x, (ij.y + 255) % 256);
  float slx = (texelFetch(u_in, xp, 0).r - texelFetch(u_in, xn, 0).r) / (2.0 * u_dx);
  float slz = (texelFetch(u_in, zp, 0).r - texelFetch(u_in, zn, 0).r) / (2.0 * u_dx);
  out_FragColor = vec4(slx, slz, 0.0, 1.0);
}
`;

interface WaveTexture {
  generateMipmap(): void;
  isDestroyed(): boolean;
  destroy(): void;
}

export interface CausticWaveHandle {
  swell: WaveTexture;
  sea: WaveTexture;
  readonly ready: boolean;
  readonly stats: { updates: number };
  dispose(): void;
}

export interface CausticWaveOptions {
  getActive: () => boolean;
  seconds: () => number;
}

const instances = new WeakMap<Cesium.Scene, CausticWaveHandle>();

export function attachCausticWave(scene: Cesium.Scene, opts: CausticWaveOptions): CausticWaveHandle | null {
  const existing = instances.get(scene);
  if (existing) return existing;
  const C = Cesium as unknown as Record<string, any>;
  const context = (scene as any).context;
  if (!context?.colorBufferFloat) return null;

  const textures: WaveTexture[] = [];
  const commands: any[] = [];
  function workingTexture(): WaveTexture {
    const tex = new C.Texture({
      context, width: CAUSTIC_WAVE_RES, height: CAUSTIC_WAVE_RES,
      pixelFormat: C.PixelFormat.RGBA, pixelDatatype: C.PixelDatatype.FLOAT,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.CLAMP_TO_EDGE, wrapT: C.WebGLConstants.CLAMP_TO_EDGE,
        minificationFilter: C.TextureMinificationFilter.NEAREST,
        magnificationFilter: C.TextureMagnificationFilter.NEAREST,
      }),
    });
    textures.push(tex);
    return tex;
  }
  function outputTexture(): WaveTexture {
    const tex = new C.Texture({
      context, width: CAUSTIC_WAVE_RES, height: CAUSTIC_WAVE_RES,
      pixelFormat: C.PixelFormat.RGBA, pixelDatatype: C.PixelDatatype.HALF_FLOAT,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.REPEAT, wrapT: C.WebGLConstants.REPEAT,
        minificationFilter: C.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
        magnificationFilter: C.TextureMagnificationFilter.LINEAR,
      }),
    });
    textures.push(tex);
    return tex;
  }
  function command(source: string, output: WaveTexture, uniforms: Record<string, () => unknown>) {
    commands.push(new C.ComputeCommand({
      fragmentShaderSource: source, outputTexture: output, uniformMap: uniforms, persists: true,
      preExecute: (cmd: any) => {
        if (!cmd.shaderProgram) {
          cmd.shaderProgram = C.ShaderProgram.fromCache({
            context,
            vertexShaderSource: C._shadersViewportQuadVS,
            fragmentShaderSource: source,
            attributeLocations: { position: 0, textureCoordinates: 1 },
          });
        }
      },
    }));
  }

  const ping = [workingTexture(), workingTexture()];
  const outputs = [outputTexture(), outputTexture()];
  for (const [bandIndex, period] of CAUSTIC_WAVE_PERIODS.entries()) {
    const band = bandIndex;
    const previousPeriod = CAUSTIC_WAVE_PERIODS[0];
    const dk = 2 * Math.PI / period;
    command(CAUSTIC_WAVE_SPECTRUM_FS, ping[0], {
      u_t: () => time,
      u_gain: () => CAUSTIC_WAVE_GAIN,
      u_dk: () => dk,
      u_band: () => band,
      u_prevPeriod: () => previousPeriod,
    });
    let current = 0;
    for (const direction of [1, 0]) {
      for (let stage = 0; stage < 8; stage++) {
        const source = FFT_STAGE_FS.replace("STAGE_CONST", `const int STAGE = ${stage}; const int HALF = ${1 << stage};`);
        const read = current;
        const write = 1 - read;
        command(source, ping[write], { u_in: () => ping[read], u_horiz: () => direction });
        current = write;
      }
    }
    command(CAUSTIC_WAVE_SLOPE_FS, outputs[bandIndex], {
      u_in: () => ping[current],
      u_dx: () => period / CAUSTIC_WAVE_RES,
    });
  }

  let time = 0;
  let lastTime = -Infinity;
  let ready = false;
  let disposed = false;
  const stats = { updates: 0 };
  const off = scene.preRender.addEventListener(() => {
    if (disposed || !opts.getActive()) return;
    const engine = (scene as any)._computeEngine;
    if (!engine) return;
    time = opts.seconds();
    if (time < lastTime) lastTime = -Infinity;
    if (ready && time - lastTime < 1 / 30) return;
    for (const cmd of commands) engine.execute(cmd);
    outputs[0].generateMipmap();
    outputs[1].generateMipmap();
    lastTime = time;
    ready = true;
    stats.updates++;
  });

  const handle: CausticWaveHandle = {
    swell: outputs[0], sea: outputs[1],
    get ready() { return ready && !disposed; },
    stats,
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      for (const cmd of commands) if (cmd.shaderProgram && !cmd.shaderProgram.isDestroyed()) cmd.shaderProgram.destroy();
      for (const tex of textures) if (!tex.isDestroyed()) tex.destroy();
      instances.delete(scene);
      debugRelease("causticWave");
    },
  };
  instances.set(scene, handle);
  debugHook("causticWave", handle);
  return handle;
}
