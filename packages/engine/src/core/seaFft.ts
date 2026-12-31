/** 海浪频谱及 GPU 着色器；资源、限频更新和降级路径由 seaFftDriver 管理。 */
export { attachSeaFft } from "./seaFftDriver";
export type { SeaFftHandle } from "./seaFftDriver";

const N = 256;
/** 真实米制平铺周期，不再将同一张活谱缩放成两套不同速度的浪。 */
export const FFT_L = 356;

/** 修正频谱后使用克制的坡度与破浪阈值，避免高增益掩盖真实水体反射。 */
export const seaFftTuning = {
  gain: 0.18,
  slopeG: 1.8,
  foamJ: 0.60,
  foamH: 0.9,
  chop: 1.0, // 补丁顶点水平位移系数
};

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

/** 公共小工具：哈希/高斯/复乘/位反转。 */
const GLSL_UTIL = /* glsl */ `
float fftHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 fftGauss(ivec2 c) {
  float u1 = fftHash(vec2(c) + vec2(127.1, 311.7));
  float u2 = fftHash(vec2(c) + vec2(269.5, 183.3));
  u1 = max(u1, 1e-5);
  float r = sqrt(-2.0 * log(u1));
  float a = 6.2831853 * u2;
  return vec2(r * cos(a), r * sin(a));
}
vec2 fftCmul(vec2 a, vec2 b) {
  return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
}
// GLSL ES 3.0 无位运算：逐位交换做 8 位反转（表驱动，x∈[0,255]）
int fftBitrev8(int x) {
  int v = x;
  int r = 0;
  for (int b = 0; b < 8; b++) {
    r = r * 2 + (v - (v / 2) * 2);
    v = v / 2;
  }
  return r;
}
`;

/**
 * 谱更新：JONSWAP γ=3.3 × TMA 浅水修正 × 方向扩散（口径同 seaSpectrum.ts 烘焙，
 * 波段改 3.2~95m）。Hermitian 用「镜像重算+共轭」逐 texel 满足；
 * 时间演化 h(k,t)=h0·e^{iωt}+h0*·e^{−iωt}（结果实值），chop 谱=−i·k̂·h。
 * u_slot=0 → 输出 (高度RG, 横向chop BA)；=1 → (纵向chop RG, 空)。
 */
export const SPECTRUM_FS = /* glsl */ `
uniform float u_t;
uniform float u_gain;
uniform float u_dk;
uniform float u_slot;
${GLSL_UTIL}
float specAmp(vec2 k) {
  float kk = length(k);
  if (kk < ${((2 * Math.PI) / 95).toFixed(6)} || kk > ${((2 * Math.PI) / 3.2).toFixed(6)}) return 0.0;
  float kp = 0.77 * 9.81 / 64.0;
  float r = kk / kp;
  float p = (0.0081 / (kk * kk * kk * kk)) * exp(-1.25 / (r * r))
          * pow(3.3, exp(-((r - 1.0) * (r - 1.0)) / 0.64));
  p *= 0.35 + 0.65 * pow(tanh(min(kk * 12.0, 10.0)), 2.0);
  float dcos = cos(atan(k.y, k.x) - ${String(Math.round(Math.PI * 0.15 * 1e5) / 1e5)});
  p *= pow(abs(dcos), 4.0) * 0.7 + 0.3 * pow(max(dcos, 0.0), 2.0);
  return sqrt(p);
}
float kOf(int i) {
  return float((i <= ${N / 2}) ? i : i - ${N}) * u_dk;
}
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  vec2 k = vec2(kOf(ij.x), kOf(ij.y));
  float kk = max(length(k), 1e-6);
  float amp = specAmp(k) * u_dk * u_gain;
  ivec2 m = ivec2((${N} - ij.x) % ${N}, (${N} - ij.y) % ${N});
  // k/-k 两个独立初始谱配对演化，保证所有时刻 h(-k,t)=conj(h(k,t))。
  vec2 h0 = amp * fftGauss(ij);
  vec2 hm = specAmp(-k) * u_dk * u_gain * fftGauss(m);
  float w = sqrt(9.81 * kk * min(tanh(kk * 12.0), 1.0));
  float a = w * u_t;
  vec2 e = vec2(cos(a), sin(a));
  vec2 ht = fftCmul(h0, e) + fftCmul(vec2(hm.x, -hm.y), vec2(e.x, -e.y));
  vec2 chx = fftCmul(vec2(0.0, -k.x / kk), ht);
  vec2 chz = fftCmul(vec2(0.0, -k.y / kk), ht);
  if (u_slot < 0.5) {
    out_FragColor = vec4(ht, chx);
  } else {
    out_FragColor = vec4(chz, vec2(0.0));
  }
}
`;

/**
 * 一级 DIT 蝶形：一张纹理里的 RG/BA 两组复信号沿同一轴一起变换（2D 谱每轴
 * 都要变换，两信号各自 8+8 级＝32 个 pass）。正指数＝合成/逆变换。
 * 注：曾试过「每 pass 只变换一个信号组的轴」省一半 pass——错：水平变换必须
 * 把 RG+BA 全部元素混在一起蝶形，分组会破坏每行的一维变换完整性，已回退。
 * 也试过「单 pass 双输出」——Cesium ComputeEngine framebuffer 只有
 * colorTextures:[outputTexture] 一槽，不支持 MRT。
 */
export const FFT_STAGE_FS = /* glsl */ `
uniform sampler2D u_in;
uniform int u_horiz;
// 级参数烘焙进各自 pass 的源码常量（避免运行时 pow 破坏整数精度）
STAGE_CONST
${GLSL_UTIL}
void main() {
  ivec2 oc = ivec2(gl_FragCoord.xy);
  int i = (u_horiz == 1) ? oc.x : oc.y;
  // GLSL ES 3.0 无位运算：用整数除/模等价实现
  bool top = ((i / HALF) - ((i / HALF) / 2) * 2) == 0;
  int q = top ? (i + HALF) : (i - HALF);
  int s0 = (STAGE == 0) ? fftBitrev8(i) : i;
  int sq = (STAGE == 0) ? fftBitrev8(q) : q;
  ivec2 pc = (u_horiz == 1) ? ivec2(s0, oc.y) : ivec2(oc.x, s0);
  ivec2 qc = (u_horiz == 1) ? ivec2(sq, oc.y) : ivec2(oc.x, sq);
  vec4 pa = texelFetch(u_in, pc, 0);
  vec4 pb = texelFetch(u_in, qc, 0);
  int k = i - (i / HALF) * HALF;
  float ang = 6.2831853 * float(k) / float(HALF * 2);
  vec2 W = vec2(cos(ang), sin(ang));
  // 下半区 pa 是奇支、pb 是偶支：蝶形必须为 even - W * odd。
  vec2 rg = top ? (pa.rg + fftCmul(W, pb.rg)) : (pb.rg - fftCmul(W, pa.rg));
  vec2 ba = top ? (pa.ba + fftCmul(W, pb.ba)) : (pb.ba - fftCmul(W, pa.ba));
  out_FragColor = vec4(rg.x, rg.y, ba.x, ba.y);
}
`;

/**
 * 汇总：高度差分→切空间法线（编码同旧烘焙图：n·0.5+0.5，调用方 .rgb*2−1 还原）；
 * chop 差分雅可比 J2≈1+∂chx/∂x+∂chz/∂z + 浪高阈值 → A 通道白沫。
 */
export const ASSEMBLE_FS = /* glsl */ `
uniform sampler2D u_pa;
uniform sampler2D u_qa;
uniform float u_dx;
uniform float u_slopeG;
uniform float u_foamJ;
uniform float u_foamH;
ivec2 wp(ivec2 p) { return ivec2((p.x + ${N}) % ${N}, (p.y + ${N}) % ${N}); }
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  ivec2 xp = wp(ij + ivec2(2, 0));
  ivec2 xn = wp(ij - ivec2(2, 0));
  ivec2 zp = wp(ij + ivec2(0, 2));
  ivec2 zn = wp(ij - ivec2(0, 2));
  float hC = texelFetch(u_pa, ij, 0).r;
  float slx = (texelFetch(u_pa, xp, 0).r - texelFetch(u_pa, xn, 0).r) / (4.0 * u_dx) * u_slopeG;
  float slz = (texelFetch(u_pa, zp, 0).r - texelFetch(u_pa, zn, 0).r) / (4.0 * u_dx) * u_slopeG;
  float nrm = inversesqrt(slx * slx + slz * slz + 1.0);
  float jxx = (texelFetch(u_pa, xp, 0).b - texelFetch(u_pa, xn, 0).b) / (4.0 * u_dx);
  float jzz = (texelFetch(u_qa, zp, 0).r - texelFetch(u_qa, zn, 0).r) / (4.0 * u_dx);
  float J2 = 1.0 + jxx + jzz;
  float foam = (1.0 - smoothstep(u_foamJ - 0.20, u_foamJ + 0.10, J2))
             * smoothstep(u_foamH, u_foamH * 1.9, hC);
  out_FragColor = vec4(-slx * nrm * 0.5 + 0.5, -slz * nrm * 0.5 + 0.5,
                       nrm * 0.5 + 0.5, clamp(foam, 0.0, 1.0));
}
`;

// ---------------------------------------------------------------------------
// 顶点位移低通高度（open-water 迁移阶段一：活谱从「只管法线」升级为「也驱动几何」）
// ---------------------------------------------------------------------------

/** 低通截断半径（纹素）。σ=4.5 纹素≈6.3 m，±σ·2.67 截断，25 抽头可分离两 pass。 */
export const HEIGHT_RADIUS = 12;

/**
 * 高斯低通权重（归一化、对称）。用途：把顶点位移场里 ~16 m 以下的短波压掉——
 * 近区水面网格步长 8 m，短于 16 m（其 Nyquist）的波在顶点上会混叠成噪声；
 * ≥24 m 的涌浪基本保留。片元法线/泡沫路径（texOut 全谱）不受此核影响。
 */
export function heightKernel(sigma = 4.5, radius = HEIGHT_RADIUS): number[] {
  const w: number[] = [];
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    w.push(v);
    sum += v;
  }
  return w.map((v) => v / sum);
}

const HEIGHT_WEIGHTS = heightKernel();

/**
 * 高度低通卷积：读终态谱纹理的 .r 实空间高度，写低通后高度。
 * u_horiz=1 横 pass、=0 纵 pass；谱场按 FFT_L 平铺周期，邻域索引模 256 回绕。
 * 权重烘焙进源码常量（同 FFT_STAGE 的 STAGE_CONST 做法）。
 */
export const HEIGHT_FS = /* glsl */ `
uniform sampler2D u_in;
uniform int u_horiz;
const int R = ${HEIGHT_RADIUS};
const float W[${HEIGHT_WEIGHTS.length}] = float[${HEIGHT_WEIGHTS.length}](${HEIGHT_WEIGHTS.map((v) => v.toFixed(8)).join(", ")});
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  float acc = 0.0;
  for (int i = 0; i < ${HEIGHT_WEIGHTS.length}; i++) {
    int o = i - R;
    ivec2 c = (u_horiz == 1)
      ? ivec2((ij.x + o + ${N}) % ${N}, ij.y)
      : ivec2(ij.x, (ij.y + o + ${N}) % ${N});
    acc += W[i] * texelFetch(u_in, c, 0).r;
  }
  out_FragColor = vec4(acc, 0.0, 0.0, 1.0);
}
`;
