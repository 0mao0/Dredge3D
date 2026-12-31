/**
 * 海浪谱 → 平铺法线图（启动时 CPU 一次性烘焙，运行期零开销）。
 *
 * 做法：JONSWAP 谱 × 方向扩散取振幅、随机相位，在离散 k 网格上做周期 IFFT
 * （周期性由离散谱天然保证，贴图无缝平铺），得到高度场后差分求法线。
 * 这是社区 FFT 海洋（abyssal-ocean / fft-ocean）的「谱」内核，
 * 我们只取它的一帧静态结果当细节法线，不做每帧模拟——核显帧率优先。
 *
 * 烘焙参数口径：风速 8 m/s、水深 12 m（浅滩量级）、瓦片边长 512 m。
 */

const N = 512;
const TILE_M = 512; // 瓦片对应的真实边长（米）

/** 一维基-2 Cooley–Tukey，就地变换。 */
function fft1d(re: Float64Array, im: Float64Array, inverse: boolean) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/** 谱振幅：JONSWAP 峰形 × 方向扩散 × 浅水高频抑制。k 网格即基频整数倍 → IFFT 周期。 */
function spectrumAmplitude(kx: number, ky: number) {
  const k = Math.hypot(kx, ky);
  if (k < 2 * Math.PI / TILE_M || k > Math.PI / 4) return 0; // λ ∈ [8m, 256m]
  const g = 9.81;
  const wind = 8;
  const depth = 12;
  const kp = (0.77 * g) / (wind * wind); // JONSWAP 峰波数（8m/s 风 → λp≈54m）
  const alpha = 0.0081;
  const r = k / kp;
  // JONSWAP 峰形（γ=3.3）× Phillips k^-4 底 × 顺风为主的方向扩散
  let p = (alpha / (k * k * k * k)) * Math.exp(-1.25 / (r * r)) * Math.pow(3.3, Math.exp(-((r - 1) ** 2) / 0.64));
  const depthK = Math.min(k * depth, 10);
  p *= 0.35 + 0.65 * Math.tanh(depthK) ** 2; // TMA 浅水修正：短波在浅滩被压
  const dir = Math.atan2(ky, kx);
  const windDir = Math.PI * 0.15;
  const dcos = Math.cos(dir - windDir);
  p *= Math.abs(dcos) ** 4 * 0.7 + 0.3 * Math.max(dcos, 0) ** 2;
  return Math.sqrt(p);
}

/**
 * 烘焙平铺法线图：RGB = 法线(切空间)×0.5+0.5。启动调用一次（~100ms）。
 */
export function bakeSeaNormalMap(): HTMLCanvasElement {
  const re = new Float64Array(N * N);
  const im = new Float64Array(N * N);
  const dk = (2 * Math.PI) / TILE_M;
  let seed = 20261101;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let j = 0; j < N; j++) {
    const ky = (j <= N / 2 ? j : j - N) * dk;
    for (let i = 0; i < N; i++) {
      const kx = (i <= N / 2 ? i : i - N) * dk;
      const a = spectrumAmplitude(kx, ky);
      if (a === 0) continue;
      // Hermitian 对称由「只在 i,j 全网格放随机复数、IFFT 后取实部」替代——
      // 相位随机复高斯，虚部丢弃后场仍是实值（周期性不变，视觉谱相同）。
      const ph = rand() * Math.PI * 2;
      const idx = j * N + i;
      re[idx] = a * Math.cos(ph);
      im[idx] = a * Math.sin(ph);
    }
  }
  // 行列两次一维 IFFT → 空间域高度场
  const rows = new Float64Array(N);
  const colsIm = new Float64Array(N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      rows[i] = re[j * N + i];
      colsIm[i] = im[j * N + i];
    }
    fft1d(rows, colsIm, true);
    for (let i = 0; i < N; i++) {
      re[j * N + i] = rows[i];
      im[j * N + i] = colsIm[i];
    }
  }
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      rows[j] = re[j * N + i];
      colsIm[j] = im[j * N + i];
    }
    fft1d(rows, colsIm, true);
    for (let j = 0; j < N; j++) {
      re[j * N + i] = rows[j];
      im[j * N + i] = colsIm[j];
    }
  }

  // 高度场差分 → 法线（wrap-around 保平铺）
  const canvas = document.createElement("canvas");
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;
  const img = ctx.createImageData(N, N);
  let hmax = 0;
  for (let i = 0; i < N * N; i++) hmax = Math.max(hmax, Math.abs(re[i]));
  const hs = hmax > 1e-6 ? 1 / hmax : 1; // 归一化到 ±1
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const xm = (x - 1 + N) % N;
      const xp = (x + 1) % N;
      const ym = (y - 1 + N) % N;
      const yp = (y + 1) % N;
      const dx = (re[y * N + xp] - re[y * N + xm]) * hs * 0.5 * 3.2; // 陡度增益
      const dy = (re[yp * N + x] - re[ym * N + x]) * hs * 0.5 * 3.2;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const o = (y * N + x) * 4;
      img.data[o] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      img.data[o + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      img.data[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}
