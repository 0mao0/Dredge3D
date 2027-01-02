/**
 * 焦散光场（阶段六：open-water 迁移）——移植 demo 的 `causticCode` 光子溅射。
 *
 * demo 用 WebGPU 顶点着色器把 256×256 个水面网格单元的折射光线前端溅射到 768² RGBA16F
 * 目标（加性混合），片元用源坐标的屏幕导数 |det ∂source/∂screen| 得汇聚比，输出
 * min(7, ratio)·flux。Cesium 的 ComputeCommand 只有全屏 quad、无加性混合，这里直接用
 * Cesium 的 ShaderProgram / VertexArray / DrawCommand / Framebuffer / RenderState 做同一件事：
 *   - 实例化画 256×256 个 quad（每实例 6 顶点，corner 走顶点属性，cell 用 gl_InstanceID）；
 *   - 顶点着色器逐字移植折射：g = sea*.94 + swell*.186，n=normalize(-g,1)（ENU z-up），
 *     ray=normalize(-sun.x, -sun.y, -.49-sun.z*.5)，η=.751，dest=uv+diff*(6.4/17)，
 *     power=clamp(dot(-ray,n)/(-ray.z), .21, 1.54)；
 *   - 片元 dFdx/dFdy(source*768) 求 ratio=min(7,|det|)·flux，加性混合（ONE/ONE）。
 * 坡度源：u_sea/u_swell 为焦散专用 17m 风浪 / 141m 长涌波谱，分别以 LOD 1.66 / 1.41
 * 采样。输出纹理 768² 半浮点，循环平铺由 Repeat 采样器承担。
 */
import * as Cesium from "cesium";
import { debugHook, debugRelease } from "../../core/debug";
import { attachCausticWave } from "./causticWave";

/** 焦散光场口径：17m 平铺、192×192 光子单元（每边 24 格裙边无缝平铺）、512² 输出（降 56% 带宽、肉眼焦散锐度无损）。 */
export const CAUSTIC_TILE_M = 17;
export const CAUSTIC_CELLS = 192;
export const CAUSTIC_RES = 512;
export const CAUSTIC_PHOTONS = CAUSTIC_CELLS * CAUSTIC_CELLS;

/** 调试可调：坡度增益（1=demo 字面量）；fluxScale＝通量归一（demo 场景曝光已含焦散，
 *  示意底图本身已是满亮，0.62 把平均增益拉回 ≈1，保留网线对比不过曝）。 */
export const causticTuning = { slopeGain: 1.0, fluxScale: 0.62 };

export const CAUSTIC_VERTEX = /* glsl */ `
uniform sampler2D u_sea;
uniform sampler2D u_swell;
uniform vec3 u_sunENU;
uniform float u_slopeGain;
uniform float u_fluxScale;
in vec2 corner;
out vec2 v_source;
out float v_flux;
vec2 causticSlope(vec2 uv) {
  vec2 sea = textureLod(u_sea, uv, 1.66).xy;
  vec2 swell = textureLod(u_swell, uv, 1.41).xy;
  return sea * 0.94 + swell * 0.186;
}
void main() {
  int cell = gl_InstanceID;
  vec2 cellDir = vec2(float(cell % 192), float(cell / 192));
  vec2 uv = (cellDir + corner - 24.0) / 144.0;
  vec2 g = causticSlope(uv) * u_slopeGain;
  vec3 n = normalize(vec3(-g.x, -g.y, 1.0));
  vec3 ray = normalize(vec3(-u_sunENU.x, -u_sunENU.y, -0.49 - u_sunENU.z * 0.5));
  vec3 refracted = refract(ray, n, 0.751);
  vec3 regular = refract(ray, vec3(0.0, 0.0, 1.0), 0.751);
  vec2 diff = regular.xy / regular.z - refracted.xy / refracted.z;
  vec2 dest = uv + diff * (6.4 / 17.0);
  float power = clamp(dot(-ray, n) / (-ray.z), 0.21, 1.54);
  v_source = uv * 512.0;
  v_flux = power * u_fluxScale;
  gl_Position = vec4((dest - 0.5) * vec2(2.0, -2.0), 0.0, 1.0);
}
`;

export const CAUSTIC_FRAGMENT = /* glsl */ `
in vec2 v_source;
in float v_flux;
void main() {
  vec2 dx = dFdx(v_source);
  vec2 dy = dFdy(v_source);
  float ratio = abs(dx.x * dy.y - dx.y * dy.x);
  out_FragColor = vec4(min(7.0, ratio) * v_flux, 0.0, 0.0, 0.0);
}
`;

interface CausticTexture {
  isDestroyed(): boolean;
  destroy(): void;
}

export interface CausticFieldOptions {
  /** 水下 stage 是否激活（preRender 内读取）。 */
  getActive: () => boolean;
  /** 与水面网格相同的波场时钟；无快照时为 0，焦散保持静止。 */
  getTime: () => number;
  /** 太阳方向（ENU，归一化到太阳方向）。 */
  getSunENU: () => Cesium.Cartesian3;
}

export interface CausticFieldHandle {
  texture: CausticTexture;
  /** 首帧成功溅射后为 true；stage 用它决定焦散采样是否生效。 */
  readonly ready: boolean;
  readonly stats: { updates: number };
  dispose(): void;
}

const instances = new WeakMap<Cesium.Scene, CausticFieldHandle>();

/** 挂载焦散光场 pass；不支持浮点颜色缓冲时返回 null（stage 退回无焦散增益 1）。 */
export function attachCausticField(scene: Cesium.Scene, opts: CausticFieldOptions): CausticFieldHandle | null {
  const existing = instances.get(scene);
  if (existing) return existing;
  const C = Cesium as unknown as Record<string, any>;
  const context = (scene as any).context;
  if (!context?.colorBufferFloat) return null;
  const wave = attachCausticWave(scene, {
    getActive: opts.getActive,
    seconds: opts.getTime,
  });
  if (!wave) return null;

  const texture = new C.Texture({
    context,
    width: CAUSTIC_RES,
    height: CAUSTIC_RES,
    pixelFormat: C.PixelFormat.RGBA,
    pixelDatatype: C.PixelDatatype.HALF_FLOAT,
    sampler: new C.Sampler({
      wrapS: C.WebGLConstants.REPEAT,
      wrapT: C.WebGLConstants.REPEAT,
      minificationFilter: C.TextureMinificationFilter.LINEAR,
      magnificationFilter: C.TextureMagnificationFilter.LINEAR,
    }),
  }) as CausticTexture;

  const geometry = new C.Geometry({
    attributes: {
      corner: new C.GeometryAttribute({
        componentDatatype: C.ComponentDatatype.FLOAT,
        componentsPerAttribute: 2,
        values: new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]),
      }),
    },
    primitiveType: C.PrimitiveType.TRIANGLES,
  });
  const vertexArray = C.VertexArray.fromGeometry({
    context,
    geometry,
    attributeLocations: { corner: 0 },
    bufferUsage: C.BufferUsage.STATIC_DRAW,
    interleave: false,
  });

  const shaderProgram = C.ShaderProgram.fromCache({
    context,
    vertexShaderSource: CAUSTIC_VERTEX,
    fragmentShaderSource: CAUSTIC_FRAGMENT,
    attributeLocations: { corner: 0 },
  });

  const viewport = new C.BoundingRectangle(0, 0, CAUSTIC_RES, CAUSTIC_RES);
  const renderState = C.RenderState.fromCache({
    viewport,
    blending: {
      enabled: true,
      equationRgb: C.WebGLConstants.FUNC_ADD,
      equationAlpha: C.WebGLConstants.FUNC_ADD,
      functionSourceRgb: C.WebGLConstants.ONE,
      functionSourceAlpha: C.WebGLConstants.ONE,
      functionDestinationRgb: C.WebGLConstants.ONE,
      functionDestinationAlpha: C.WebGLConstants.ONE,
    },
  });
  const clearState = C.RenderState.fromCache({ viewport });
  const framebuffer = new C.Framebuffer({
    context,
    colorTextures: [texture],
    destroyAttachments: false,
  });
  const clearCommand = new C.ClearCommand({ color: new C.Color(0, 0, 0, 0) });

  const uniformMap = {
    u_sea: () => wave.sea,
    u_swell: () => wave.swell,
    u_sunENU: () => opts.getSunENU(),
    u_slopeGain: () => causticTuning.slopeGain,
    u_fluxScale: () => causticTuning.fluxScale,
  };
  const drawCommand = new C.DrawCommand({
    vertexArray,
    primitiveType: C.PrimitiveType.TRIANGLES,
    shaderProgram,
    uniformMap,
    framebuffer,
    renderState,
    count: 6,
    instanceCount: CAUSTIC_PHOTONS,
  });

  const stats = { updates: 0 };
  let ready = false;
  let lastTime = -Infinity;
  let disposed = false;
  const off = scene.preRender.addEventListener(() => {
    if (disposed || !opts.getActive() || !wave.ready) return;
    const now = performance.now();
    if (ready && now - lastTime < 50) return;
    lastTime = now;
    clearCommand.framebuffer = framebuffer;
    clearCommand.renderState = clearState;
    clearCommand.execute(context);
    drawCommand.framebuffer = framebuffer;
    drawCommand.execute(context);
    ready = true;
    stats.updates++;
  });

  const handle: CausticFieldHandle = {
    texture,
    get ready() { return ready; },
    stats,
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      if (shaderProgram && !shaderProgram.isDestroyed()) shaderProgram.destroy();
      if (vertexArray && !vertexArray.isDestroyed()) vertexArray.destroy();
      framebuffer.destroy();
      if (!texture.isDestroyed()) texture.destroy();
      wave.dispose();
      instances.delete(scene);
      debugRelease("causticField");
    },
  };
  instances.set(scene, handle);
  debugHook("causticField", { handle, tuning: causticTuning, wave });
  return handle;
}
