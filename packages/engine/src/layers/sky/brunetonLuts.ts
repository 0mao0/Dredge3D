/**
 * Bruneton 预计算大气散射 LUT 烘焙（spike，2026-12-13）。
 *
 * 来源：Scrawk/Brunetons-Improved-Atmospheric-Scattering（BSD-3-Clause，
 * Copyright (c) 2017 Eric Bruneton；底层模型 Precomputed Atmospheric
 * Scattering, INRIA 2008，同 BSD-3）。物理参数取该仓库 Demo.cs 的地球配置
 * （ASTM G-173 太阳光谱、IUP Bremen 臭氧截面、Ångström α=0 气溶胶、g=0.8）。
 * 几何改用应用 raymarch 同口径：地球 6371 km、壳顶 6431 km（60 km 壳）。
 *
 * 与上游差异（spike 裁剪，均为有意简化）：
 * - 烘单次散射（Rayleigh + Mie）＋第 2、3 阶多重散射＋透射率。
 *   每阶两步（上游 Precomputation.compute 同构）：散射密度（球面积分读低阶辐射）
 *   ＋沿射线积分得该阶辐射；地面反照项上游预计算内置 0，此处同样跳过。
 * - 48 波长谱归并到 680/550/450 nm 三通道（上游 ToVector 同口径）。
 * - LUT 以 16-bit 定点编码进 RGBA8 画布（RG 两通道一个标量），画布即 Cesium
 *   sampler2D 载体（与 noise.ts 同一上传路径），避免 8-bit 直接量化的色带。
 * - 3D 散射 LUT（nu×mu_s 打包 x 轴、mu 为 y 轴、r 为切片）竖排进单张 2D 图集，
 *   运行时手动三线性：切片间两抽头 + 切片内硬件双线性。
 */

export interface BrunetonLutSizes {
  nu: number;
  mus: number;
  mu: number;
  r: number;
  /** 单次/多重散射积分区间数（上游 50；quick 档降采样换烘焙时长） */
  samples: number;
  /** 多重散射射线积分区间数（上游 50；quick 档降采样） */
  msSamples: number;
  /** 球面积分 θ 采样数（上游 16，φ=2θ）；quick 档降采样 */
  sphere: number;
  /** 单平面宽 = nu*mus */
  planeW: number;
  /** 散射图集：6 平面（rayleigh rgb + mie rgb）× planeW × mu*r */
  scatterW: number;
  scatterH: number;
  /** 透射率图集：3 平面 × 256 × 64 */
  transW: number;
  transH: number;
}

export interface BrunetonLuts {
  sizes: BrunetonLutSizes;
  transmittance: HTMLCanvasElement;
  scatter: HTMLCanvasElement;
  /** 第 2、3 阶多重散射辐射图集（RGB 三平面），运行时逐阶累加 */
  multiple: HTMLCanvasElement[];
}

/** quick＝headless 截图档（软件光栅下秒级）；full＝真实 GPU 启动档。 */
export function brunetonLutSizes(quick: boolean): BrunetonLutSizes {
  const s = quick
    ? { nu: 8, mus: 16, mu: 64, r: 16, samples: 32, msSamples: 24, sphere: 8 }
    : { nu: 8, mus: 32, mu: 128, r: 32, samples: 50, msSamples: 50, sphere: 16 };
  return {
    ...s,
    planeW: s.nu * s.mus,
    scatterW: 6 * s.nu * s.mus,
    scatterH: s.mu * s.r,
    transW: 768,
    transH: 64,
  };
}

// ---- 物理参数（米制，系数 per-meter）。Demo.cs earth 配置换算 ----
const K_RAYLEIGH = 1.24062e-6; // rayleigh_scattering = K·λ⁻⁴，λ 单位 µm
const K_MIE_BETA = 5.328e-3 / 1200.0; // Ångström α=0：气溶胶散射系数随波长平坦
const K_MIE_ALBEDO = 0.9;
const K_OZONE_MAX_DENSITY = (300.0 * 2.687e20) / 15000.0; // 300 Dobson / 15 km 剖面积分
const OZONE_CS = [1.209e-25, 3.5e-25, 2.316e-26]; // 680/550/450 nm（IUP Bremen 233K）
const SOLAR_IRR = [1.474, 1.8504, 2.03474]; // ASTM G-173 同 bin 均值 W/m²

const RAY_SCAT = [0.68, 0.55, 0.45].map((l) => K_RAYLEIGH / Math.pow(l, 4));
const MIE_SCAT = MIE_EXT_BASE().map((x) => x * K_MIE_ALBEDO);
const MIE_EXT = MIE_EXT_BASE();
const ABS_EXT = OZONE_CS.map((c) => K_OZONE_MAX_DENSITY * c);
function MIE_EXT_BASE(): number[] {
  return [K_MIE_BETA, K_MIE_BETA, K_MIE_BETA];
}

// 定点标度：透射率 ∈[0,1]；散射辐射 L_um 峰值 < 16 量级；
// 散射密度量级 ~1e-5/m（辐射×散射系数×立体角），单独给标度避免量化淹没。
export const S_TRANS = 1.0;
export const S_SCAT = 16.0;
export const S_DEN = 1e-3;

const v3 = (v: number[]): string => `vec3(${v.map((x) => x.toExponential(6)).join(", ")})`;

const COMMON_GLSL = /* glsl */ `
precision highp float;
const float PI = 3.141592653589793;
const float BOTTOM = 6371000.0;
const float TOP = 6431000.0;
const vec3 RAY_SCAT = ${v3(RAY_SCAT)};
const vec3 MIE_SCAT = ${v3(MIE_SCAT)};
const vec3 MIE_EXT = ${v3(MIE_EXT)};
const vec3 ABS_EXT = ${v3(ABS_EXT)};
const vec3 SOLAR = ${v3(SOLAR_IRR)};
const float SUN_ANG = 0.004675;
const float MU_S_MIN = -0.5;

float safeSqrt(float a) { return sqrt(max(a, 0.0)); }
float clampRadius(float r) { return clamp(r, BOTTOM, TOP); }
float distTop(float r, float mu) {
  return max(-r * mu + safeSqrt(r * r * (mu * mu - 1.0) + TOP * TOP), 0.0);
}
float distBottom(float r, float mu) {
  return max(-r * mu - safeSqrt(r * r * (mu * mu - 1.0) + BOTTOM * BOTTOM), 0.0);
}
float densRay(float h) { return clamp(exp(-h / 8000.0), 0.0, 1.0); }
float densMie(float h) { return clamp(exp(-h / 1200.0), 0.0, 1.0); }
float densO3(float h) {
  return h < 25000.0
    ? clamp(h / 15000.0 - 2.0 / 3.0, 0.0, 1.0)
    : clamp(-h / 15000.0 + 8.0 / 3.0, 0.0, 1.0);
}
float tcFromUnit(float x, float n) { return 0.5 / n + x * (1.0 - 1.0 / n); }
float unitFromTc(float u, float n) { return (u - 0.5 / n) / (1.0 - 1.0 / n); }
float clampCos(float x) { return clamp(x, -1.0, 1.0); }
float phaseRay(float nu) { return 3.0 / (16.0 * PI) * (1.0 + nu * nu); }
float phaseMie(float nu) {
  float g = 0.8;
  float k = 3.0 / (8.0 * PI) * (1.0 - g * g) / (2.0 + g * g);
  return k * (1.0 + nu * nu) / pow(abs(1.0 + g * g - 2.0 * g * nu), 1.5);
}
`;

/** 散射图集常量（宽/高/平面宽/各维），供查表与逆映射共用。 */
function atlasConstsGLSL(size: BrunetonLutSizes): string {
  return `
const float PW = ${size.planeW}.0;
const float AW = ${size.scatterW}.0;
const float AH = ${size.scatterH}.0;
const float NU = ${size.nu}.0;
const float MUS = ${size.mus}.0;
const float MU = ${size.mu}.0;
const float R = ${size.r}.0;
`;
}

/** 图集手动三线性查表（nu 两抽头 × r 切片两抽头 × RGB 平面），scale 为定点标度。 */
const ATLAS_LOOKUP_GLSL = /* glsl */ `
float lookupAtlas(sampler2D tex, float plane, float r, float mu, float muS, float nu,
                  bool hits, float scale) {
  vec4 uvwz = uvwzFromRMuMuSNu(r, mu, muS, nu, hits);
  float texCoordX = uvwz.x * (NU - 1.0);
  float texX = floor(texCoordX);
  float lerpX = texCoordX - texX;
  float X0 = texX * MUS + uvwz.y * MUS - 0.5;
  float Y = clamp(uvwz.z * MU - 0.5, 0.0, MU - 1.0);
  float Z = uvwz.w * R - 0.5;
  float z0 = clamp(floor(Z), 0.0, R - 1.0);
  float zf = Z - z0;
  float acc = 0.0;
  for (int n = 0; n < 2; n++) {
    float X = clamp(X0 + float(n) * MUS, 0.0, PW - 1.0);
    float wn = n == 0 ? 1.0 - lerpX : lerpX;
    for (int s = 0; s < 2; s++) {
      float z = s == 0 ? z0 : min(z0 + 1.0, R - 1.0);
      float wz = s == 0 ? 1.0 - zf : zf;
      vec2 uv = vec2((plane * PW + X + 0.5) / AW, (z * MU + Y + 0.5) / AH);
      vec4 c = textureLod(tex, uv, 0.0);
      acc += (256.0 * c.r + c.g) / 257.0 * scale * (wn * wz);
    }
  }
  return acc;
}
`;

/** 4D 映射与逆映射（上游 improved mapping，单次/密度/MS pass 共用）。 */
const MAPPING_GLSL = /* glsl */ `
// (r,mu,mu_s,nu) -> 4D texel 坐标
vec4 uvwzFromRMuMuSNu(float r, float mu, float muS, float nu, bool hits) {
  float H = sqrt(TOP * TOP - BOTTOM * BOTTOM);
  float rho = safeSqrt(r * r - BOTTOM * BOTTOM);
  float uR = tcFromUnit(rho / H, R);
  float rmu = r * mu;
  float disc = rmu * rmu - r * r + BOTTOM * BOTTOM;
  float uMu;
  if (hits) {
    float d = -rmu - safeSqrt(disc);
    float dmin = r - BOTTOM;
    float dmax = rho;
    uMu = 0.5 - 0.5 * tcFromUnit(dmax == dmin ? 0.0 : (d - dmin) / (dmax - dmin), MU / 2.0);
  } else {
    float d = -rmu + safeSqrt(disc + H * H);
    float dmin = TOP - r;
    float dmax = rho + H;
    uMu = 0.5 + 0.5 * tcFromUnit((d - dmin) / (dmax - dmin), MU / 2.0);
  }
  float d = distTop(BOTTOM, muS);
  float dmin = TOP - BOTTOM;
  float dmax = H;
  float a = (d - dmin) / (dmax - dmin);
  float A = -2.0 * MU_S_MIN * BOTTOM / (dmax - dmin);
  float uMuS = tcFromUnit(max(1.0 - a / A, 0.0) / (1.0 + a), MUS);
  float uNu = (nu + 1.0) / 2.0;
  return vec4(uNu, uMuS, uMu, uR);
}

// 图集 texel 整数坐标 -> (r,mu,mu_s,nu)（含 nu 钳制）
void rmuMuSNuFromFragCoord(vec3 fc, out float r, out float mu, out float muS, out float nu, out bool hits) {
  float nuF = floor(fc.x / MUS);
  float muSF = mod(fc.x, MUS);
  vec4 uvwz = vec4(nuF, muSF, fc.y, fc.z) / vec4(NU - 1.0, MUS, MU, R);
  float H = sqrt(TOP * TOP - BOTTOM * BOTTOM);
  float rho = H * unitFromTc(uvwz.w, R);
  r = sqrt(rho * rho + BOTTOM * BOTTOM);
  if (uvwz.z < 0.5) {
    float dmin = r - BOTTOM;
    float dmax = rho;
    float d = dmin + (dmax - dmin) * unitFromTc(1.0 - 2.0 * uvwz.z, MU / 2.0);
    mu = d == 0.0 ? -1.0 : clampCos(-(rho * rho + d * d) / (2.0 * r * d));
    hits = true;
  } else {
    float dmin = TOP - r;
    float dmax = rho + H;
    float d = dmin + (dmax - dmin) * unitFromTc(2.0 * uvwz.z - 1.0, MU / 2.0);
    mu = d == 0.0 ? 1.0 : clampCos((H * H - rho * rho - d * d) / (2.0 * r * d));
    hits = false;
  }
  float xMuS = unitFromTc(uvwz.y, MUS);
  float dmin = TOP - BOTTOM;
  float dmax = H;
  float A = -2.0 * MU_S_MIN * BOTTOM / (dmax - dmin);
  float a = (A - xMuS * A) / (1.0 + xMuS * A);
  float d = dmin + min(a, A) * (dmax - dmin);
  muS = d == 0.0 ? 1.0 : clampCos((H * H - d * d) / (2.0 * BOTTOM * d));
  nu = clampCos(uvwz.x * 2.0 - 1.0);
  nu = clamp(nu, mu * muS - sqrt((1.0 - mu * mu) * (1.0 - muS * muS)),
                 mu * muS + sqrt((1.0 - mu * mu) * (1.0 - muS * muS)));
}
`;

/** 透射率图集读取（三平面 fixed16 解码）与段间透射率。 */
function transGLSL(size: BrunetonLutSizes): string {
  return `
const float TW = ${size.transW}.0;
const float TH = ${size.transH}.0;
vec3 transTop(float r, float mu) {
  float H = sqrt(TOP * TOP - BOTTOM * BOTTOM);
  float rho = safeSqrt(r * r - BOTTOM * BOTTOM);
  float d = distTop(r, mu);
  float dmin = TOP - r;
  float dmax = rho + H;
  float xm = (d - dmin) / (dmax - dmin);
  float xr = rho / H;
  vec2 uvPlane = vec2(tcFromUnit(xm, 256.0), tcFromUnit(xr, TH));
  vec3 T = vec3(0.0);
  for (int p = 0; p < 3; p++) {
    vec2 uv = vec2((float(p) * 256.0 + uvPlane.x * 256.0) / TW, uvPlane.y);
    vec4 c = textureLod(uTrans, uv, 0.0);
    float v = (256.0 * c.r + c.g) / 257.0;
    T[p] = v;
  }
  return T;
}
vec3 transBetween(float r, float mu, float d, bool hits) {
  float rd = clampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
  float mud = clampCos((r * mu + d) / rd);
  if (hits) {
    return min(transTop(rd, -mud) / transTop(r, -mu), vec3(1.0));
  }
  return min(transTop(r, mu) / transTop(rd, mud), vec3(1.0));
}
`;
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const make = (type: number, src: string) => {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(`bruneton bake: ${gl.getShaderInfoLog(sh) ?? "unknown"}`);
    }
    return sh;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, make(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, make(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`bruneton bake link: ${gl.getProgramInfoLog(p) ?? "unknown"}`);
  }
  return p;
}

const QUAD_VS = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

interface Fbo {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
}

function makeFBO(gl: WebGL2RenderingContext, w: number, h: number): Fbo {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, tex };
}

/** 透射率图集：fragcoord → (r,mu) → 三通道 optical length → fixed16 定点。 */
function transFS(size: BrunetonLutSizes): string {
  return `#version 300 es
${COMMON_GLSL}
out vec4 outColor;
const float TH = ${size.transH}.0;

float opticalTop(int prof, float r, float mu) {
  float dx = distTop(r, mu) / 500.0;
  float sum = 0.0;
  for (int i = 0; i <= 500; i++) {
    float d = float(i) * dx;
    float ri = sqrt(d * d + 2.0 * r * mu * d + r * r);
    float h = ri - BOTTOM;
    float y = prof == 0 ? densRay(h) : (prof == 1 ? densMie(h) : densO3(h));
    float w = (i == 0 || i == 500) ? 0.5 : 1.0;
    sum += y * w * dx;
  }
  return sum;
}

void main() {
  vec2 fc = gl_FragCoord.xy;
  float plane = floor(fc.x / 256.0);
  vec2 uv = vec2((fc.x - plane * 256.0 + 0.5) / 256.0, (fc.y + 0.5) / TH);
  float H = sqrt(TOP * TOP - BOTTOM * BOTTOM);
  float xmu = unitFromTc(uv.x, 256.0);
  float xr = unitFromTc(uv.y, TH);
  float rho = H * xr;
  float r = sqrt(rho * rho + BOTTOM * BOTTOM);
  float dmin = TOP - r;
  float dmax = rho + H;
  float d = dmin + xmu * (dmax - dmin);
  float mu = d == 0.0 ? 1.0 : clampCos((H * H - rho * rho - d * d) / (2.0 * r * d));

  vec3 od = RAY_SCAT * opticalTop(0, r, mu)
          + MIE_EXT * opticalTop(1, r, mu)
          + ABS_EXT * opticalTop(2, r, mu);
  vec3 T = exp(-od);
  float v = plane < 0.5 ? T.r : (plane < 1.5 ? T.g : T.b);
  float q = clamp(v / ${S_TRANS.toFixed(1)}, 0.0, 1.0) * 65535.0;
  float hi = floor(q / 256.0);
  float lo = q - hi * 256.0;
  outColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}
`;
}

/** 散射图集：fragcoord → (nu,mu_s,mu,r) → 单次散射积分（查透射率图集）→ fixed16。 */
function scatterFS(size: BrunetonLutSizes): string {
  return `#version 300 es
${COMMON_GLSL}
out vec4 outColor;
uniform sampler2D uTrans;
${atlasConstsGLSL(size)}
${transGLSL(size)}
const int SAMPLES = ${size.samples};
vec3 transToSun(float r, float muS) {
  float sinTh = BOTTOM / r;
  float cosTh = -sqrt(max(1.0 - sinTh * sinTh, 0.0));
  float step = smoothstep(-sinTh * SUN_ANG, sinTh * SUN_ANG, muS - cosTh);
  return transTop(r, muS) * step;
}

${MAPPING_GLSL}

void singleScattering(float r, float mu, float muS, float nu, bool hits,
                      out vec3 rayleigh, out vec3 mie) {
  float dx = (hits ? distBottom(r, mu) : distTop(r, mu)) / float(SAMPLES);
  vec3 rSum = vec3(0.0);
  vec3 mSum = vec3(0.0);
  for (int i = 0; i <= SAMPLES; i++) {
    float d = float(i) * dx;
    float rd = clampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
    float muSd = clampCos((r * muS + d * nu) / rd);
    vec3 T = transBetween(r, mu, d, hits) * transToSun(rd, muSd);
    float w = (i == 0 || i == SAMPLES) ? 0.5 : 1.0;
    rSum += T * densRay(rd - BOTTOM) * w;
    mSum += T * densMie(rd - BOTTOM) * w;
  }
  rayleigh = rSum * dx * SOLAR * RAY_SCAT;
  mie = mSum * dx * SOLAR * MIE_SCAT;
}

void main() {
  vec2 fc2 = gl_FragCoord.xy;
  float plane = floor(fc2.x / PW);
  float xIn = fc2.x - plane * PW;
  float slice = floor(fc2.y / MU);
  float muY = fc2.y - slice * MU;
  float r; float mu; float muS; float nu; bool hits;
  rmuMuSNuFromFragCoord(vec3(xIn, muY, slice), r, mu, muS, nu, hits);
  vec3 rayleigh; vec3 mie;
  singleScattering(r, mu, muS, nu, hits, rayleigh, mie);
  vec3 v = plane < 2.5 ? rayleigh : mie;
  float ch = mod(plane, 3.0);
  float value = ch < 0.5 ? v.r : (ch < 1.5 ? v.g : v.b);
  float q = clamp(value / ${S_SCAT.toFixed(1)}, 0.0, 1.0) * 65535.0;
  float hi = floor(q / 256.0);
  float lo = q - hi * 256.0;
  outColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}
`;
}

/** 第 n 阶散射密度 LUT：球面积分读 (n-1) 阶辐射（上游 ComputeScatteringDensity）。 */
function densityFS(size: BrunetonLutSizes, prevIsSingle: boolean): string {
  const sc = S_SCAT.toFixed(1);
  return `#version 300 es
${COMMON_GLSL}
${atlasConstsGLSL(size)}
${MAPPING_GLSL}
${ATLAS_LOOKUP_GLSL}
uniform sampler2D uSingle;
uniform sampler2D uPrev;
uniform int uPrevSingle;
out vec4 outColor;
const int SPHERE = ${size.sphere};
void main() {
  vec2 fc2 = gl_FragCoord.xy;
  float plane = floor(fc2.x / PW);
  float xIn = fc2.x - plane * PW;
  float slice = floor(fc2.y / MU);
  float muY = fc2.y - slice * MU;
  float r; float mu; float muS; float nu; bool hits;
  rmuMuSNuFromFragCoord(vec3(xIn, muY, slice), r, mu, muS, nu, hits);
  // 视线-太阳参考系（上游同构）：omega=(sin zenith 轴,0,cos)，omega_s 由 (mu_s,nu) 重建
  float ox = sqrt(max(1.0 - mu * mu, 0.0));
  float sx = ox == 0.0 ? 0.0 : (nu - mu * muS) / ox;
  float sy = sqrt(max(1.0 - sx * sx - muS * muS, 0.0));
  vec3 omega = vec3(ox, 0.0, mu);
  vec3 omegaS = vec3(sx, sy, muS);
  float densR = densRay(r - BOTTOM);
  float densM = densMie(r - BOTTOM);
  float dtheta = PI / float(SPHERE);
  float dphi = PI / float(SPHERE);
  vec3 S = vec3(0.0);
  for (int l = 0; l < SPHERE; l++) {
    float theta = (float(l) + 0.5) * dtheta;
    float ct = cos(theta);
    float st = sin(theta);
    bool hitsG = ct < 0.0 && r * r * (ct * ct - 1.0) + BOTTOM * BOTTOM >= 0.0;
    for (int m = 0; m < 2 * SPHERE; m++) {
      float phi = (float(m) + 0.5) * dphi;
      vec3 wi = vec3(cos(phi) * st, sin(phi) * st, ct);
      float nu1 = dot(omegaS, wi);
      float nu2 = dot(omega, wi);
      vec3 Lprev;
      if (uPrevSingle == 1) {
        vec3 ray = vec3(
          lookupAtlas(uSingle, 0.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uSingle, 1.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uSingle, 2.0, r, ct, muS, nu1, hitsG, ${sc}));
        vec3 mie = vec3(
          lookupAtlas(uSingle, 3.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uSingle, 4.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uSingle, 5.0, r, ct, muS, nu1, hitsG, ${sc}));
        Lprev = ray * phaseRay(nu1) + mie * phaseMie(nu1);
      } else {
        Lprev = vec3(
          lookupAtlas(uPrev, 0.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uPrev, 1.0, r, ct, muS, nu1, hitsG, ${sc}),
          lookupAtlas(uPrev, 2.0, r, ct, muS, nu1, hitsG, ${sc}));
      }
      float dw = dtheta * dphi * st;
      S += Lprev * (RAY_SCAT * densR * phaseRay(nu2) + MIE_SCAT * densM * phaseMie(nu2)) * dw;
    }
  }
  float v = plane < 0.5 ? S.r : (plane < 1.5 ? S.g : S.b);
  float q = clamp(v / ${S_DEN}, 0.0, 1.0) * 65535.0;
  float hi = floor(q / 256.0);
  float lo = q - hi * 256.0;
  outColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}
`;
}

/** 第 n 阶多重散射 LUT：沿射线积分密度 LUT（上游 ComputeMultipleScattering）。 */
function msFS(size: BrunetonLutSizes): string {
  return `#version 300 es
${COMMON_GLSL}
uniform sampler2D uTrans;
uniform sampler2D uDen;
${atlasConstsGLSL(size)}
${transGLSL(size)}
${MAPPING_GLSL}
${ATLAS_LOOKUP_GLSL}
out vec4 outColor;
const int MSAMPLES = ${size.msSamples};
void main() {
  vec2 fc2 = gl_FragCoord.xy;
  float plane = floor(fc2.x / PW);
  float xIn = fc2.x - plane * PW;
  float slice = floor(fc2.y / MU);
  float muY = fc2.y - slice * MU;
  float r; float mu; float muS; float nu; bool hits;
  rmuMuSNuFromFragCoord(vec3(xIn, muY, slice), r, mu, muS, nu, hits);
  float dx = (hits ? distBottom(r, mu) : distTop(r, mu)) / float(MSAMPLES);
  vec3 sum = vec3(0.0);
  for (int i = 0; i <= MSAMPLES; i++) {
    float d = float(i) * dx;
    float rd = clampRadius(sqrt(d * d + 2.0 * r * mu * d + r * r));
    float muI = clampCos((r * mu + d) / rd);
    float muSI = clampCos((r * muS + d * nu) / rd);
    vec3 Sd = vec3(
      lookupAtlas(uDen, 0.0, rd, muI, muSI, nu, hits, ${S_DEN}),
      lookupAtlas(uDen, 1.0, rd, muI, muSI, nu, hits, ${S_DEN}),
      lookupAtlas(uDen, 2.0, rd, muI, muSI, nu, hits, ${S_DEN}));
    vec3 T = transBetween(r, mu, d, hits);
    float w = (i == 0 || i == MSAMPLES) ? 0.5 : 1.0;
    sum += Sd * T * dx * w;
  }
  float v = plane < 0.5 ? sum.r : (plane < 1.5 ? sum.g : sum.b);
  float q = clamp(v / ${S_SCAT.toFixed(1)}, 0.0, 1.0) * 65535.0;
  float hi = floor(q / 256.0);
  float lo = q - hi * 256.0;
  outColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}
`;
}

/** 启动期烘焙：透射率＋单次散射＋第 2、3 阶多重散射图集。 */
export function bakeBrunetonLuts(quick: boolean): BrunetonLuts {
  const sizes = brunetonLutSizes(quick);
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
  });
  if (!gl) throw new Error("bruneton: WebGL2 unavailable");

  const trans = makeFBO(gl, sizes.transW, sizes.transH);
  const scatter = makeFBO(gl, sizes.scatterW, sizes.scatterH);

  const transProg = compile(gl, QUAD_VS, transFS(sizes));
  gl.bindFramebuffer(gl.FRAMEBUFFER, trans.fbo);
  gl.viewport(0, 0, sizes.transW, sizes.transH);
  gl.useProgram(transProg);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  const scatterProg = compile(gl, QUAD_VS, scatterFS(sizes));
  gl.bindFramebuffer(gl.FRAMEBUFFER, scatter.fbo);
  gl.viewport(0, 0, sizes.scatterW, sizes.scatterH);
  gl.useProgram(scatterProg);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, trans.tex);
  gl.uniform1i(gl.getUniformLocation(scatterProg, "uTrans"), 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  // FBO -> 默认帧缓冲 -> 2D 画布（字节原样过画布，与 noise.ts 同路径）
  const blit = (src: Fbo, w: number, h: number): HTMLCanvasElement => {
    canvas.width = w;
    canvas.height = h;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    out.getContext("2d")!.drawImage(gl.canvas, 0, 0, w, h);
    return out;
  };
  const transmittance = blit(trans, sizes.transW, sizes.transH);
  const scatterCanvas = blit(scatter, sizes.scatterW, sizes.scatterH);

  // 多重散射第 2、3 阶：先烘散射密度（球面积分），再沿射线积分得该阶辐射。
  // 前阶图集以 FBO 纹理直传，不回画布往返；blit 只负责最终交付的画布。
  const den = makeFBO(gl, sizes.scatterW, sizes.scatterH);
  const ms = makeFBO(gl, sizes.scatterW, sizes.scatterH);
  const denSingleProg = compile(gl, QUAD_VS, densityFS(sizes, true));
  const denMsProg = compile(gl, QUAD_VS, densityFS(sizes, false));
  const msProg = compile(gl, QUAD_VS, msFS(sizes));
  const multiple: HTMLCanvasElement[] = [];
  let prevTex = scatter.tex;
  for (const order of [2, 3]) {
    const single = order === 2;
    gl.bindFramebuffer(gl.FRAMEBUFFER, den.fbo);
    gl.viewport(0, 0, sizes.scatterW, sizes.scatterH);
    const dp = single ? denSingleProg : denMsProg;
    gl.useProgram(dp);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, scatter.tex);
    gl.uniform1i(gl.getUniformLocation(dp, "uSingle"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, single ? scatter.tex : prevTex);
    gl.uniform1i(gl.getUniformLocation(dp, "uPrev"), 1);
    gl.uniform1i(gl.getUniformLocation(dp, "uPrevSingle"), single ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, ms.fbo);
    gl.viewport(0, 0, sizes.scatterW, sizes.scatterH);
    gl.useProgram(msProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, den.tex);
    gl.uniform1i(gl.getUniformLocation(msProg, "uDen"), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, trans.tex);
    gl.uniform1i(gl.getUniformLocation(msProg, "uTrans"), 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    multiple.push(blit(ms, sizes.scatterW, sizes.scatterH));
    prevTex = ms.tex;
  }

  const lose = gl.getExtension("WEBGL_lose_context");
  lose?.loseContext();
  return { sizes, transmittance, scatter: scatterCanvas, multiple };
}