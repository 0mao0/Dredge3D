/**
 * 体积云噪声离屏生成：三维 Perlin-Worley 基础图集、Worley 侵蚀图集、二维天气图。
 *
 * 用独立 WebGL2 上下文现场烘焙（各轴周期性噪声，保证平铺无缝），
 * 渲染后立即 drawImage 拷贝到 2D 画布，再交给 Cesium 当 sampler2D 上传。
 * 零外部资源依赖。
 */

const BASE_SIZE = 128; // 基础噪声 128^3
const DETAIL_SIZE = 32; // 侵蚀噪声 32^3
const TILES_PER_ROW = 8; // 每行瓦片数，z 切片共 64 层
const WEATHER_SIZE = 512;

export interface CloudNoise {
  base: HTMLCanvasElement;
  detail: HTMLCanvasElement;
  weather: HTMLCanvasElement;
  /** 云族侵蚀图集（cloud-lab 技法移植，许可见 families.ts 头）：R=value fbm，GBA=3 Worley */
  erosion: HTMLCanvasElement;
}

const NOISE_FS = `#version 300 es
precision highp float;

out vec4 outColor;

uniform int uMode; // 0=基础 128^3  1=侵蚀 32^3  2=天气 2D  3=云族侵蚀 128^3

float saturate1(float x) { return clamp(x, 0.0, 1.0); }

// 对格点先取模再哈希：噪声在 [0,1]^3 各轴严格周期，图集平铺无缝
vec3 hash33(vec3 cell, float freq) {
  vec3 p = mod(cell, vec3(freq));
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

float hash21(vec2 cell, float freq) {
  vec2 p = mod(cell, vec2(freq));
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// 反相 Worley（核内高、边界低），云的圆润团块感
float worley(vec3 uv, float freq) {
  vec3 id = floor(uv * freq);
  vec3 f = fract(uv * freq);
  float d = 1e4;
  for (int x = -1; x <= 1; x++)
  for (int y = -1; y <= 1; y++)
  for (int z = -1; z <= 1; z++) {
    vec3 o = vec3(float(x), float(y), float(z));
    vec3 jitter = hash33(id + o, freq);
    vec3 diff = o + jitter - f;
    d = min(d, dot(diff, diff));
  }
  return 1.0 - sqrt(d);
}

// 周期性梯度噪声
float perlin(vec3 uv, float freq) {
  vec3 id = floor(uv * freq);
  vec3 f = fract(uv * freq);
  vec3 w = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float g000 = dot(hash33(id, freq) * 2.0 - 1.0, f);
  float g100 = dot(hash33(id + vec3(1, 0, 0), freq) * 2.0 - 1.0, f - vec3(1, 0, 0));
  float g010 = dot(hash33(id + vec3(0, 1, 0), freq) * 2.0 - 1.0, f - vec3(0, 1, 0));
  float g110 = dot(hash33(id + vec3(1, 1, 0), freq) * 2.0 - 1.0, f - vec3(1, 1, 0));
  float g001 = dot(hash33(id + vec3(0, 0, 1), freq) * 2.0 - 1.0, f - vec3(0, 0, 1));
  float g101 = dot(hash33(id + vec3(1, 0, 1), freq) * 2.0 - 1.0, f - vec3(1, 0, 1));
  float g011 = dot(hash33(id + vec3(0, 1, 1), freq) * 2.0 - 1.0, f - vec3(0, 1, 1));
  float g111 = dot(hash33(id + vec3(1, 1, 1), freq) * 2.0 - 1.0, f - vec3(1, 1, 1));
  float gx00 = mix(g000, g100, w.x);
  float gx10 = mix(g010, g110, w.x);
  float gx01 = mix(g001, g101, w.x);
  float gx11 = mix(g011, g111, w.x);
  return mix(mix(gx00, gx10, w.y), mix(gx01, gx11, w.y), w.z) * 0.7 + 0.5;
}

float worleyFbm(vec3 uv, float freq) {
  return worley(uv, freq) * 0.625 + worley(uv, freq * 2.0) * 0.25 + worley(uv, freq * 4.0) * 0.125;
}

float perlinFbm(vec3 uv, float freq) {
  float amp = 0.5;
  float sum = 0.0;
  float norm = 0.0;
  for (int i = 0; i < 5; i++) {
    sum += perlin(uv, freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.0;
  }
  return sum / norm;
}

float vnoise2(vec2 uv, float freq) {
  vec2 id = floor(uv * freq);
  vec2 f = fract(uv * freq);
  vec2 w = f * f * (3.0 - 2.0 * f);
  float a = hash21(id, freq);
  float b = hash21(id + vec2(1, 0), freq);
  float c = hash21(id + vec2(0, 1), freq);
  float d = hash21(id + vec2(1, 1), freq);
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}

float fbm2(vec2 uv, float freq) {
  float amp = 0.5;
  float sum = 0.0;
  float norm = 0.0;
  for (int i = 0; i < 5; i++) {
    sum += vnoise2(uv, freq) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.0;
  }
  return sum / norm;
}

float remapPw(float v, float lo) {
  // Perlin-Worley：以 Worley 为下限抬升 Perlin，保证云核密度充足
  return saturate1(lo + v * (1.0 - lo));
}

// ---------- uMode=3：云族侵蚀图集（cloud-lab noise.mjs lattice 语义移植） ----------
// 来源 github.com/lovisdotio/cloud-lab（Lovis Odin）；获许可使用（口头，2026-12-13），
// 书面确认前不对外再分发。通道语义契约见 families.ts 头。

// 频率对齐：cloud-lab 图集 96^3，本图集 128^3，晶格频率按 128/96 缩放保持物理胞尺寸
const float EROSION_FREQ_SCALE = 128.0 / 96.0;

// 值晶格（noise.mjs lattice(n,1)）：格点随机值 + smoothstep 三线性插值
float valueLattice(vec3 uv, float freq) {
  vec3 id = floor(uv * freq);
  vec3 f = fract(uv * freq);
  vec3 w = f * f * (3.0 - 2.0 * f);
  float c000 = hash33(id, freq).x;
  float c100 = hash33(id + vec3(1, 0, 0), freq).x;
  float c010 = hash33(id + vec3(0, 1, 0), freq).x;
  float c110 = hash33(id + vec3(1, 1, 0), freq).x;
  float c001 = hash33(id + vec3(0, 0, 1), freq).x;
  float c101 = hash33(id + vec3(1, 0, 1), freq).x;
  float c011 = hash33(id + vec3(0, 1, 1), freq).x;
  float c111 = hash33(id + vec3(1, 1, 1), freq).x;
  return mix(mix(mix(c000, c100, w.x), mix(c010, c110, w.x), w.y),
             mix(mix(c001, c101, w.x), mix(c011, c111, w.x), w.y), w.z);
}

// 独立抖动 Worley（noise.mjs lattice(n,3) 每通道独立随机偏移）：seed 平移抖动场
float worleySeeded(vec3 uv, float freq, float seed) {
  vec3 id = floor(uv * freq);
  vec3 f = fract(uv * freq);
  float d = 1e4;
  for (int x = -1; x <= 1; x++)
  for (int y = -1; y <= 1; y++)
  for (int z = -1; z <= 1; z++) {
    vec3 o = vec3(float(x), float(y), float(z));
    vec3 jitter = hash33(id + o + seed, freq);
    vec3 diff = o + jitter - f;
    d = min(d, dot(diff, diff));
  }
  return 1.0 - sqrt(d);
}

void main() {
  ivec2 pc = ivec2(gl_FragCoord.xy);

  if (uMode == 2) {
    vec2 uv = (vec2(pc) + 0.5) / ${WEATHER_SIZE}.0;
    float coverage = fbm2(uv, 5.0);
    float type = fbm2(uv + vec2(0.37, 0.19), 3.0);
    outColor = vec4(saturate1(coverage), saturate1(type), 0.0, 1.0);
    return;
  }

  float tilePx = uMode == 1 ? ${DETAIL_SIZE}.0 : ${BASE_SIZE}.0;
  // 首末像素烘同一个周期端点；图集不能靠 REPEAT 跨过相邻切片。
  vec2 inTile = fract(mod(vec2(pc), tilePx) / (tilePx - 1.0));
  int tile = (pc.y / int(tilePx)) * ${TILES_PER_ROW} + (pc.x / int(tilePx));
  vec3 p = vec3(inTile, (float(tile) + 0.5) / (${TILES_PER_ROW * TILES_PER_ROW}.0));

  if (uMode == 3) {
    // R=四倍频 value fbm（权重 .58/.25/.12/.05，freq 4/8/16/32），GBA=三枚抖动 Worley
    // （freq 5/11/23，seed 分离抖动场）——cloud-lab cells.dat 通道语义逐字移植
    float fbm = 0.0;
    fbm += valueLattice(p, 4.0 * EROSION_FREQ_SCALE) * 0.58;
    fbm += valueLattice(p, 8.0 * EROSION_FREQ_SCALE) * 0.25;
    fbm += valueLattice(p, 16.0 * EROSION_FREQ_SCALE) * 0.12;
    fbm += valueLattice(p, 32.0 * EROSION_FREQ_SCALE) * 0.05;
    // 四通道全是数据（R=fbm，GBA=三枚 Worley）：本上下文 premultipliedAlpha:false，
    // alpha 通道携带数据不被浏览器反预乘吹饱和（与 mode0 的 alpha=1 约定不同源）
    outColor = vec4(
      fbm,
      worleySeeded(p, 5.0 * EROSION_FREQ_SCALE, 0.0),
      worleySeeded(p, 11.0 * EROSION_FREQ_SCALE, 17.0),
      worleySeeded(p, 23.0 * EROSION_FREQ_SCALE, 41.0)
    );
    return;
  }

  if (uMode == 0) {
    float per = perlinFbm(p, 4.0);
    float wor = worleyFbm(p, 4.0);
    // Perlin-Worley：以 Worley 为下限抬升 Perlin，保证云核密度充足
    float pw = remapPw(per, wor);
    // alpha 必须写 1：WebGL 画布按预乘 alpha 走合成与纹理上传，
    // alpha < 1 会让浏览器做 un-premultiply 把 RGB 吹饱和
    outColor = vec4(pw, worleyFbm(p, 6.0), worleyFbm(p, 12.0), 1.0);
  } else {
    outColor = vec4(worley(p, 2.0), worley(p, 4.0), worley(p, 8.0), 1.0);
  }
}
`;

function compile(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const make = (type: number, src: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`noise shader: ${gl.getShaderInfoLog(shader) ?? "unknown"}`);
    }
    return shader;
  };
  const program = gl.createProgram()!;
  gl.attachShader(program, make(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(program, make(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`noise program: ${gl.getProgramInfoLog(program) ?? "unknown"}`);
  }
  return program;
}

// 全屏三角形，零顶点属性（gl_VertexID 展开）
const QUAD_VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

function copyTo2D(gl: WebGL2RenderingContext, width: number, height: number): HTMLCanvasElement {
  // 渲染后立刻拷贝：WebGL 画布在合成后 drawing buffer 会被清空
  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("noise: 2d context unavailable");
  ctx.drawImage(gl.canvas, 0, 0, width, height);
  return out;
}

export function generateCloudNoise(): CloudNoise {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024;
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
  });
  if (!gl) throw new Error("noise: WebGL2 unavailable");

  const program = compile(gl, QUAD_VS, NOISE_FS);
  gl.useProgram(program);
  const modeLoc = gl.getUniformLocation(program, "uMode");

  gl.viewport(0, 0, 1024, 1024);
  gl.uniform1i(modeLoc, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const base = copyTo2D(gl, 1024, 1024);

  // 云族侵蚀图集与基础图集同布局（1024²＝8×8 瓦片×128²，z 共 64 层）
  gl.uniform1i(modeLoc, 3);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const erosion = copyTo2D(gl, 1024, 1024);

  canvas.width = 256;
  canvas.height = 256;
  gl.viewport(0, 0, 256, 256);
  gl.uniform1i(modeLoc, 1);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const detail = copyTo2D(gl, 256, 256);

  canvas.width = WEATHER_SIZE;
  canvas.height = WEATHER_SIZE;
  gl.viewport(0, 0, WEATHER_SIZE, WEATHER_SIZE);
  gl.uniform1i(modeLoc, 2);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const weather = copyTo2D(gl, WEATHER_SIZE, WEATHER_SIZE);

  const lose = gl.getExtension("WEBGL_lose_context");
  lose?.loseContext();
  return { base, detail, weather, erosion };
}
