import * as Cesium from "cesium";

/**
 * 堤体 SDF 数据源（2026-11-03 水堤关系轮）：把堤线折线 RDP 折叠成线段，
 * 编码进 1×2N RGBA float 纹理，水面片元按「点到堤轴线距离 → 梯形断面」解析出
 * 堤面高程——青绿浅滩 / 贴滩白沫的现成 bedH 通路由此自动感知堤体。
 * 断面常数与 dikeMesh.ts 同源（BASE_HEIGHT/-12、BASE_HALF_WIDTH/24、
 * CREST_HALF_WIDTH/7）；堤体几何改了这里必须跟。
 * 不用贴图烘焙而用解析 SDF 的原因：泥面图 ~99m/px 塞不下 48m 堤脚，且水线
 * 泡沫带只有 1~3m 宽，纹理分辨率永远不够；解析式逐像素求值任意缩放都锐利。
 */
export { DIKE_BASE_H, DIKE_CREST_HALF, DIKE_BASE_HALF } from "./dikeProfile";
import { DIKE_BASE_H, DIKE_CREST_HALF, DIKE_BASE_HALF } from "./dikeProfile";

/** 折叠后的堤轴线段（米制，方向单位化）。 */
export type DikeSeg = {
  ax: number;
  ay: number;
  dx: number;
  dy: number;
  len: number;
  crest: number;
};

/** 渲染层内部类未进公共 d.ts（seaFft 同例），最小结构类型承接。 */
interface CsTexture {
  copyFrom(options: {
    xOffset?: number;
    yOffset?: number;
    source: { width: number; height: number; arrayBufferView: ArrayBufferView };
  }): void;
  destroy(): void;
}

export type DikeBedPack = {
  /** Cesium.Texture（float 数据纹理；类型走最小结构，运行期由 Material 采样）。 */
  texture: CsTexture;
  /** 折叠段数（u_dikeN 初值与 GLSL 循环上界同源）。 */
  count: number;
  /** 堤群包围盒（米，含裙边）minX/minY/maxX/maxY——盒外片元一次判定即跳过循环。 */
  box: Cesium.Cartesian4;
};

/** 迭代式 RDP 简化（保留首末点，tol＝垂距米）。 */
function rdp(pts: [number, number][], tol: number): [number, number][] {
  const keep = new Array<boolean>(pts.length).fill(false);
  keep[0] = keep[pts.length - 1] = true;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b <= a + 1) continue;
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1e-12;
    let imax = a;
    let dmax = 0;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      const d = Math.abs(dy * (px - ax) - dx * (py - ay)) / len;
      if (d > dmax) {
        imax = i;
        dmax = d;
      }
    }
    if (dmax > tol) {
      keep[imax] = true;
      stack.push([a, imax], [imax, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** 折叠所需的最小堤线形状（core/repo.ts 的 DikeSpec 结构兼容）。 */
export type DikeLine = { id: string; crest: number; points: [number, number][] };

/** 堤线折线 → 米制线段（容差 1m 起步，超 120 段翻倍容差重折；实测 62 段）。 */
export function collapseDikeSegments(
  dikes: readonly DikeLine[],
  toMeters: (lon: number, lat: number) => [number, number],
  ids?: ReadonlySet<string>,
): DikeSeg[] {
  const MAX_SEG = 120;
  let segs: DikeSeg[] = [];
  for (let tol = 1.0; tol <= 16.0; tol *= 2) {
    segs = [];
    for (const dike of dikes) {
      if (ids && !ids.has(dike.id)) continue;
      const kept = rdp(
        dike.points.map(([lon, lat]) => toMeters(lon, lat)),
        tol,
      );
      for (let i = 0; i + 1 < kept.length; i++) {
        const [ax, ay] = kept[i];
        const [bx, by] = kept[i + 1];
        const vx = bx - ax;
        const vy = by - ay;
        const len = Math.hypot(vx, vy);
        if (len < 0.5) continue; // 亚米碎段无视觉收益
        segs.push({ ax, ay, dx: vx / len, dy: vy / len, len, crest: dike.crest });
      }
    }
    if (segs.length <= MAX_SEG) break;
  }
  return segs;
}

/**
 * 线段 → float 纹理（每段占相邻 2 texel：偶=(Ax,Ay,Dx,Dy)、奇=(L,crest,0,0)；
 * 单行 1×2N，flipY 无歧义）。失败返回 null＝调用方置 u_dikeN=0 降级为无堤模式。
 */
export function bakeDikeBed(
  context: unknown,
  segs: DikeSeg[],
): DikeBedPack | null {
  try {
    const n = segs.length;
    if (!n) return null;
    const data = new Float32Array(n * 2 * 4);
    segs.forEach((s, i) => {
      data.set([s.ax, s.ay, s.dx, s.dy], i * 8);
      data.set([s.len, s.crest, 0, 0], i * 8 + 4);
    });
    // WrapMode 未进公共导出，走 WebGLConstants（值即 GL 常量，seaFft 同例）；
    // 空纹理 + copyFrom 数据上传（float 采样是 WebGL2 核心能力，无需扩展）。
    const C = Cesium as unknown as Record<string, any>;
    const texture = new C.Texture({
      context,
      width: n * 2,
      height: 1,
      pixelFormat: C.PixelFormat.RGBA,
      pixelDatatype: C.PixelDatatype.FLOAT,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.CLAMP_TO_EDGE,
        wrapT: C.WebGLConstants.CLAMP_TO_EDGE,
        minificationFilter: C.TextureMinificationFilter.NEAREST,
        magnificationFilter: C.TextureMagnificationFilter.NEAREST,
      }),
    }) as CsTexture;
    texture.copyFrom({
      source: { width: n * 2, height: 1, arrayBufferView: data },
    });
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of segs) {
      minX = Math.min(minX, s.ax, s.ax + s.dx * s.len);
      minY = Math.min(minY, s.ay, s.ay + s.dy * s.len);
      maxX = Math.max(maxX, s.ax, s.ax + s.dx * s.len);
      maxY = Math.max(maxY, s.ay, s.ay + s.dy * s.len);
    }
    const pad = DIKE_BASE_HALF + 12;
    return {
      texture,
      count: n,
      box: new Cesium.Cartesian4(minX - pad, minY - pad, maxX + pad, maxY + pad),
    };
  } catch (e) {
    console.warn(
      "[dikeBed] SDF 纹理构建失败，堤周水效降级为无堤模式",
      e instanceof Error ? `${e.name}: ${e.message}` : e,
    );
    return null;
  }
}

const f1 = (v: number) => v.toFixed(1);

/**
 * GLSL 片段（注入 SEA_SURFACE_SOURCE，须在 SEA_GLSL 之后——引用 SEA_Z）。
 * dikeBed(p, wh) 返回 vec2(堤面真米高程, 距可见水线水平米)：
 * - x 分量给 bedH=max 合成（-1e9=堤外，no-op）；
 * - y 分量给拍堤泡沫带对位。可见水线＝夸张后堤体网格与水面的实际交线：
 *   场景×20 夸张下它对应的真实高程是 SEA_Z/exagg 而非 SEA_Z，直接用真实
 *   高程水线泡沫会飘离堤脚 2~4m；按「(SEA_Z+浪抬 − exagg×堤面)/视觉坡度」
 *   求水平偏移，任何夸张倍数下泡沫都贴住看得见的交线。
 */
export function dikeBedGlsl(segCount: number): string {
  // 通用引擎默认没有堤防数据：segCount=0 时不能把 1/0=Infinity 写进 GLSL
  // （片元着色器会编译失败并停渲染）。返回同签名的空实现，行为等价于无堤。
  if (!Number.isFinite(segCount) || segCount < 1) {
    return /* glsl */ `
uniform sampler2D u_dikeTex;
uniform float u_dikeN;
uniform vec4 u_dikeBox;
uniform float u_exagg;
// 无堤（降级）：恒返回堤外哨兵，不参与堤周 SDF 合成与泡沫带。
vec2 dikeBed(vec2 p, float wh) {
  return vec2(-1e9, 1e9);
}
`;
  }
  return /* glsl */ `
// ── 堤体 SDF（core/dikeBed.ts 同构常数）──────────────────────────────
uniform sampler2D u_dikeTex; // 1×2N RGBA float：texel 2i=(Ax,Ay,Dx,Dy) 2i+1=(L,crest,0,0)
uniform float u_dikeN;       // 段数；0＝无堤（降级）
uniform vec4 u_dikeBox;      // 堤群包围盒（米）：minX/minY/maxX/maxY
uniform float u_exagg;       // 垂直夸张：堤体几何吃夸张、水面物理用真米，对齐靠它
vec2 dikeBed(vec2 p, float wh) {
  float bh = -1e9;
  float bx = 1e9;
  for (int i = 0; i < ${segCount}; i++) {
    if (float(i) >= u_dikeN) break;
    float u = (float(i) * 2.0 + 0.5) / ${(segCount * 2).toFixed(1)};
    vec4 s0 = texture(u_dikeTex, vec2(u, 0.5));
    vec2 pa = p - s0.xy;
    // 到无限直线的垂距是线段距的下界：超底宽直接跳过，省掉第二 texel 读取
    if (abs(pa.x * s0.w - pa.y * s0.z) > ${f1(DIKE_BASE_HALF)}) continue;
    vec4 s1 = texture(u_dikeTex, vec2(u + ${(1 / (segCount * 2)).toFixed(8)}, 0.5));
    float tt = clamp(dot(pa, s0.zw), 0.0, s1.x);
    float r = length(pa - s0.zw * tt);
    if (r > ${f1(DIKE_BASE_HALF)}) continue;
    float crest = s1.y;
    // 梯形断面：堤顶平台 |r|≤7m，坡面 7→24m 线性降到 -12m（真米）
    float hR = (r <= ${f1(DIKE_CREST_HALF)})
      ? crest
      : crest - (r - ${f1(DIKE_CREST_HALF)}) * (crest - ${f1(DIKE_BASE_H)})
        / ${f1(DIKE_BASE_HALF - DIKE_CREST_HALF)};
    if (hR > bh) {
      bh = hR;
      float slope = max(u_exagg * (crest - ${f1(DIKE_BASE_H)})
        / ${f1(DIKE_BASE_HALF - DIKE_CREST_HALF)}, 0.5);
      // 浪峰抬水（真米波高×夸张＝视觉爬高）→ 水线沿坡上爬 → 海侧偏移变小
      bx = (SEA_Z + wh * u_exagg - u_exagg * hR) / slope;
    }
  }
  return vec2(bh, bx);
}
`;
}
