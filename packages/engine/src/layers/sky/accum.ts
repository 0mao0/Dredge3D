import * as Cesium from "cesium";
import { GLSL_MATH } from "./glslCommon";

/**
 * 云的时间累积（TAAU，仿 cesium-volumetric-clouds 07 篇）。
 *
 * Cesium 的 PostProcessStage 不能回读自己的上一帧输出，所以累积不走链内
 * stage，走 environment.ts 已验证的 ComputeCommand 乒乓：
 *   preRender(N)：读云阶段上一帧输出 + 历史（参考相机 N-2）→ 写入累积纹理；
 *   本帧合成阶段按名换成读累积纹理，比纯云输出晚一帧，肉眼不可见。
 *
 * 相机连续移动由「中面重投影 + 方差裁剪」消化；瞬移/参数改动/首帧走
 * blend=1 硬重置，避免鬼影。
 */

/** 本帧在混合里的权重；越小历史越重、噪声收敛越慢。demo 定版 0.12。 */
const TEMPORAL_ALPHA = 0.12;
/** 方差裁剪 γ：历史被夹进当前帧邻域 ±γσ，太大留鬼影，太小退化成无累积 */
const VARIANCE_GAMMA = 1.0;
/** 瞬移判定：位移超 80m 或视向夹角超 8°（视角预设/播放跳变）直接重置 */
const TELEPORT_DIST = 80;
const TELEPORT_ANGLE_COS = Math.cos((8 * Math.PI) / 180);

interface CamSnap {
  pos: Cesium.Cartesian3;
  dir: Cesium.Cartesian3;
  right: Cesium.Cartesian3;
  up: Cesium.Cartesian3;
  tan: Cesium.Cartesian2;
}

/** 结构化 GPU 纹理：cesium 类型包不导出 Texture 类，按形状声明避免 any 扩散 */
interface GpuTexture {
  width: number;
  height: number;
  isDestroyed(): boolean;
  destroy(): void;
}

const ACCUM_FS = /* glsl */ `
uniform sampler2D uCurrentTex;  // 云阶段上一帧输出（预乘 rgba）
uniform sampler2D uHistoryTex;  // 累积历史
uniform vec3 uCamPos;
uniform vec3 uCamDir;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform vec3 uPrevCamPos;
uniform vec3 uPrevCamDir;
uniform vec3 uPrevCamRight;
uniform vec3 uPrevCamUp;
uniform vec2 uTanHalfFov;
uniform vec2 uPrevTanHalfFov;
uniform vec2 uTexel;
uniform float uBaseRadius;
uniform float uTopRadius;
uniform float uTemporalAlpha;
in vec2 v_textureCoordinates;

${GLSL_MATH}

// 云壳中面距离（中面解析解）：云壳厚 3.5km，用它代表该像素的云深，
// 重投影误差在亚像素量级，省一个深度通道。
float shellMidDistance(vec3 ro, vec3 rd) {
  float camR = length(ro);
  vec2 tTop = raySphere(ro, rd, uTopRadius);
  vec2 tBase = raySphere(ro, rd, uBaseRadius);
  float tN;
  float tF;
  if (camR < uBaseRadius) {
    if (tBase.y <= 0.0) return -1.0;
    tN = tBase.y;
    tF = tTop.y;
  } else if (camR < uTopRadius) {
    tN = 0.0;
    tF = tTop.y;
  } else {
    if (tTop.x <= 0.0) return -1.0;
    tN = tTop.x;
    tF = tBase.y > 0.0 ? tBase.y : tTop.y;
  }
  if (tF <= tN) return -1.0;
  return 0.5 * (tN + tF);
}

// 方差裁剪：把历史夹进当前帧 3×3 邻域的均值±γσ，防云边拖鬼影
vec4 clipToNeighborhood(vec4 history, vec2 uv, vec2 texel, float gamma) {
  vec4 m1 = vec4(0.0);
  vec4 m2 = vec4(0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec4 c = texture(uCurrentTex, uv + vec2(float(dx), float(dy)) * texel);
      m1 += c;
      m2 += c * c;
    }
  }
  m1 /= 9.0;
  m2 /= 9.0;
  vec4 sigma = sqrt(max(m2 - m1 * m1, vec4(0.0)));
  return clamp(history, m1 - gamma * sigma, m1 + gamma * sigma);
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 current = texture(uCurrentTex, uv);
  vec2 ndc = uv * 2.0 - 1.0;
  vec3 rd = normalize(
    uCamDir +
    uCamRight * (ndc.x * uTanHalfFov.x) +
    uCamUp * (ndc.y * uTanHalfFov.y)
  );
  float t = shellMidDistance(uCamPos, rd);
  vec3 point = uCamPos + rd * t;
  vec3 rel = point - uPrevCamPos;
  float z = dot(rel, uPrevCamDir);
  if (t <= 0.0 || z <= 1.0 || uTemporalAlpha >= 0.999) {
    out_FragColor = current; // 历史不可用或硬重置：本帧说了算
    return;
  }
  vec2 prevUv = vec2(
    dot(rel, uPrevCamRight) / (z * uPrevTanHalfFov.x),
    dot(rel, uPrevCamUp) / (z * uPrevTanHalfFov.y)
  ) * 0.5 + 0.5;
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    out_FragColor = current; // 投出屏外（相机转太快），丢历史
    return;
  }
  vec4 history = clipToNeighborhood(texture(uHistoryTex, prevUv), uv, uTexel, ${VARIANCE_GAMMA.toFixed(1)});
  out_FragColor = mix(history, current, uTemporalAlpha);
}
`;

export interface CloudAccumulator {
  /** 累积结果纹理（合成阶段读这张）；未就绪时 undefined */
  current(): GpuTexture | undefined;
  /** 每帧 preRender 调用：快照相机、按需重建纹理、排队累积 */
  preRender(): void;
  /** 云参数/时间被改动时调用：下一帧 blend=1 硬重置 */
  markDirty(): void;
  dispose(): void;
}

export function createCloudAccumulator(
  viewer: Cesium.Viewer,
  cloudStage: Cesium.PostProcessStage,
  shell: { baseRadius: () => number; topRadius: () => number },
): CloudAccumulator {
  const C = Cesium as unknown as Record<string, any>;
  const scene = viewer.scene;
  const context = (scene as unknown as { context: any }).context;
  const stage = cloudStage as unknown as { outputTexture?: GpuTexture };

  let texA: GpuTexture | null = null;
  let texB: GpuTexture | null = null;
  let writeIndex = 1; // 先写 B 读 A，逐帧交换
  let lastWritten: GpuTexture | null = null;
  let commands: any[] = [];
  let lastWidth = 0;
  let lastHeight = 0;
  let dirty = true; // 首帧即硬重置
  // 快照链：cur=上一帧渲染所用相机，prev=上上帧（历史纹理的参考相机）
  let snapCur: CamSnap | null = null;
  let snapPrev: CamSnap | null = null;

  function texture(width: number, height: number): GpuTexture {
    return new C.Texture({
      context,
      width,
      height,
      pixelFormat: C.PixelFormat.RGBA,
      // 8 位存累积结果会量化出条带，半精度是 TAA 标配
      pixelDatatype: C.PixelDatatype.HALF_FLOAT,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.CLAMP_TO_EDGE,
        wrapT: C.WebGLConstants.CLAMP_TO_EDGE,
        minificationFilter: C.TextureMinificationFilter.LINEAR,
        magnificationFilter: C.TextureMinificationFilter.LINEAR,
      }),
    });
  }

  function snapshot(): CamSnap | null {
    const cam = viewer.camera;
    const frustum = cam.frustum as Cesium.PerspectiveFrustum;
    if (!frustum.fovy || !frustum.aspectRatio) return null; // 正交等非常规投影不累积
    const tanY = Math.tan(frustum.fovy * 0.5);
    return {
      pos: Cesium.Cartesian3.clone(cam.positionWC),
      dir: Cesium.Cartesian3.clone(cam.directionWC),
      right: Cesium.Cartesian3.clone(cam.rightWC),
      up: Cesium.Cartesian3.clone(cam.upWC),
      tan: new Cesium.Cartesian2(tanY * frustum.aspectRatio, tanY),
    };
  }

  function teleport(a: CamSnap, b: CamSnap): boolean {
    const moved = Cesium.Cartesian3.distance(a.pos, b.pos) > TELEPORT_DIST;
    const turned = Cesium.Cartesian3.dot(a.dir, b.dir) < TELEPORT_ANGLE_COS;
    const zoomed = Math.abs(a.tan.x - b.tan.x) / Math.max(a.tan.x, 1e-4) > 0.02;
    return moved || turned || zoomed;
  }

  function ensureTextures(width: number, height: number): boolean {
    if (texA && texB && width === lastWidth && height === lastHeight) return true;
    disposeTextures();
    texA = texture(width, height);
    texB = texture(width, height);
    lastWidth = width;
    lastHeight = height;
    // 写 A 读 B / 写 B 读 A 两条命令，按帧交换
    commands = [texA, texB].map((write) => new C.ComputeCommand({
      fragmentShaderSource: ACCUM_FS,
      outputTexture: write,
      uniformMap: {
        uCurrentTex: () => stage.outputTexture,
        uHistoryTex: () => (write === texA ? texB : texA),
        uCamPos: () => snapCur!.pos,
        uCamDir: () => snapCur!.dir,
        uCamRight: () => snapCur!.right,
        uCamUp: () => snapCur!.up,
        uPrevCamPos: () => snapPrev!.pos,
        uPrevCamDir: () => snapPrev!.dir,
        uPrevCamRight: () => snapPrev!.right,
        uPrevCamUp: () => snapPrev!.up,
        uTanHalfFov: () => snapCur!.tan,
        uPrevTanHalfFov: () => snapPrev!.tan,
        uTexel: () => new Cesium.Cartesian2(1 / lastWidth, 1 / lastHeight),
        uBaseRadius: shell.baseRadius,
        uTopRadius: shell.topRadius,
        uTemporalAlpha: () => (dirty ? 1.0 : TEMPORAL_ALPHA),
      },
      persists: true,
    }));
    dirty = true;
    return false;
  }

  function disposeTextures(): void {
    for (const cmd of commands) {
      if (cmd.shaderProgram && !cmd.shaderProgram.isDestroyed()) cmd.shaderProgram.destroy();
    }
    commands = [];
    for (const tex of [texA, texB]) {
      if (tex && !tex.isDestroyed()) tex.destroy();
    }
    texA = texB = null;
  }

  function preRender(): void {
    const out = stage.outputTexture;
    if (!out || out.width < 2) return; // 云阶段尚未出图
    if (out.width !== lastWidth || out.height !== lastHeight) {
      ensureTextures(out.width, out.height);
      return; // 新纹理首帧跳过，下一帧起累积
    }
    if (commands.length < 2 || !snapCur || !snapPrev) {
      pushSnapshots();
      dirty = true;
      return;
    }
    if (teleport(snapCur, snapPrev)) dirty = true;
    const engine = (scene as unknown as { _computeEngine?: { execute(cmd: any): void } })._computeEngine;
    if (!engine) return;
    engine.execute(commands[writeIndex]);
    lastWritten = writeIndex === 0 ? texA : texB;
    writeIndex ^= 1;
    dirty = false;
    pushSnapshots();
  }

  function pushSnapshots(): void {
    const snap = snapshot();
    if (!snap) {
      snapCur = snapPrev = null;
      return;
    }
    snapPrev = snapCur;
    snapCur = snap;
  }

  return {
    current: () => lastWritten ?? undefined,
    preRender,
    markDirty: () => { dirty = true; },
    dispose: disposeTextures,
  };
}
