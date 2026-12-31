import * as Cesium from "cesium";
import { FFT_L, seaFftTuning, SPECTRUM_FS, FFT_STAGE_FS, ASSEMBLE_FS, HEIGHT_FS } from "./seaFft";
import { debugHook } from "./debug";

export interface Texture {
  width: number;
  height: number;
  copyFrom(options: { source: HTMLCanvasElement }): void;
  destroy(): void;
  isDestroyed(): boolean;
}
export interface SeaFftHandle {
  texOut: Texture;
  /** 低通后实空间高度（RGBA16F 线性过滤＋REPEAT 平铺）；顶点/片元/水下三方采样的位移源。 */
  texH: Texture;
  texDispP: Texture;
  texDispQ: Texture;
  readonly enabled: boolean;
  readonly stats: { updates: number; floatTextures: number };
  setEnabled(on: boolean): void;
  refreshBaked(canvas: HTMLCanvasElement): void;
  dispose(): void;
}
const instances = new WeakMap<Cesium.Scene, SeaFftHandle>();

/** 四张中间纹理交替读写；输出纹理终身稳定，Material 不会因模式切换误删资源。 */
export function attachSeaFft(scene: Cesium.Scene, seconds: () => number = () => performance.now() / 1000): SeaFftHandle | null {
  const existing = instances.get(scene);
  if (existing) return existing;
  const C = Cesium as unknown as Record<string, any>;
  const context = (scene as any).context;
  if (!context?.colorBufferFloat) return null;
  const textures: Texture[] = [], commands: any[] = [];
  /** 输出独立于 ping-pong 纹理，RGBA8 支持所有 WebGL2 设备采样。 */
  function texture(float: boolean): Texture {
    const result = new C.Texture({
      context, width: 256, height: 256, pixelFormat: C.PixelFormat.RGBA,
      pixelDatatype: float ? C.PixelDatatype.FLOAT : C.PixelDatatype.UNSIGNED_BYTE,
      sampler: new C.Sampler({
        wrapS: float ? C.WebGLConstants.CLAMP_TO_EDGE : C.WebGLConstants.REPEAT,
        wrapT: float ? C.WebGLConstants.CLAMP_TO_EDGE : C.WebGLConstants.REPEAT,
        minificationFilter: float ? C.TextureMinificationFilter.NEAREST : C.TextureMinificationFilter.LINEAR,
        magnificationFilter: float ? C.TextureMagnificationFilter.NEAREST : C.TextureMagnificationFilter.LINEAR,
      }),
    });
    textures.push(result);
    return result;
  }
  /** 仅建立计算命令，驱动阶段依序执行，永不同时读写同一纹理。 */
  function command(source: string, output: Texture, uniforms: Record<string, () => unknown>) {
    commands.push(new C.ComputeCommand({ fragmentShaderSource: source, outputTexture: output, uniformMap: uniforms, persists: true }));
  }
  const p = [texture(true), texture(true)], q = [texture(true), texture(true)];
  const texOut = texture(false);
  /** 低通高度纹理：RGBA16F 线性过滤是 WebGL2 核心能力（无需 float_linear 扩展），
   *  REPEAT 平铺配合消费端 fract(uv) 无缝采样；终身稳定，不随 ping-pong 换绑。 */
  function heightTexture(): Texture {
    const result = new C.Texture({
      context, width: 256, height: 256, pixelFormat: C.PixelFormat.RGBA,
      pixelDatatype: C.PixelDatatype.HALF_FLOAT,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.REPEAT, wrapT: C.WebGLConstants.REPEAT,
        minificationFilter: C.TextureMinificationFilter.LINEAR,
        magnificationFilter: C.TextureMagnificationFilter.LINEAR,
      }),
    });
    textures.push(result);
    return result;
  }
  let time = 0, enabled = true, lastTime = -Infinity, disposed = false, bakeDirty = false;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const stats = { updates: 0, floatTextures: 4 };
  command(SPECTRUM_FS, p[0], { u_t: () => time, u_gain: () => seaFftTuning.gain, u_dk: () => 2 * Math.PI / FFT_L, u_slot: () => 0 });
  command(SPECTRUM_FS, q[0], { u_t: () => time, u_gain: () => seaFftTuning.gain, u_dk: () => 2 * Math.PI / FFT_L, u_slot: () => 1 });
  let current = 0;
  for (const direction of [1, 0]) {
    for (let stage = 0; stage < 8; stage++) {
      const source = FFT_STAGE_FS.replace("STAGE_CONST", `const int STAGE = ${stage}; const int HALF = ${1 << stage};`);
      const read = current, write = 1 - read;
      command(source, p[write], { u_in: () => p[read], u_horiz: () => direction });
      command(source, q[write], { u_in: () => q[read], u_horiz: () => direction });
      current = write;
    }
  }
  const finalP = p[current], finalQ = q[current];
  command(ASSEMBLE_FS, texOut, {
    u_pa: () => finalP, u_qa: () => finalQ, u_dx: () => FFT_L / 256,
    u_slopeG: () => seaFftTuning.slopeG, u_foamJ: () => seaFftTuning.foamJ, u_foamH: () => seaFftTuning.foamH,
  });
  // 顶点位移低通高度：终态谱 p[0].r → 横 pass 写 p[1]（链末已死的草稿纹理）→ 纵 pass 写 texH。
  // 排在 ASSEMBLE 之后按序执行，读写依赖单向，不违反「永不同时读写同一纹理」。
  const texH = heightTexture();
  command(HEIGHT_FS, p[1], { u_in: () => finalP, u_horiz: () => 1 });
  command(HEIGHT_FS, texH, { u_in: () => p[1], u_horiz: () => 0 });
  const off = scene.preRender.addEventListener(() => {
    if (disposed) return;
    if (!enabled) {
      if (bakeDirty) { texOut.copyFrom({ source: canvas }); bakeDirty = false; }
      return;
    }
    const engine = (scene as any)._computeEngine;
    time = seconds();
    if (!engine || time - lastTime < 1 / 30) return;
    for (const cmd of commands) engine.execute(cmd);
    lastTime = time;
    stats.updates++;
  });
  const handle: SeaFftHandle = {
    texOut, texH, texDispP: finalP, texDispQ: finalQ, stats,
    get enabled() { return enabled; },
    /** 模式切换后立即更新下一帧，禁用时不会计算频谱。 */
    setEnabled(on) { enabled = on; lastTime = -Infinity; },
    /** 直接上传缩放后的 CPU 纹理，完全移除外部地图服务的私有绘图器依赖。 */
    refreshBaked(source) {
      canvas.getContext("2d")!.drawImage(source, 0, 0, 256, 256);
      bakeDirty = true;
      if (!enabled) texOut.copyFrom({ source: canvas });
    },
    /** 场景拆卸时释放命令程序和自有纹理，重复调用安全。 */
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      for (const cmd of commands) if (cmd.shaderProgram && !cmd.shaderProgram.isDestroyed()) cmd.shaderProgram.destroy();
      for (const tex of textures) if (!tex.isDestroyed()) tex.destroy();
      instances.delete(scene);
    },
  };
  instances.set(scene, handle);
  debugHook("seaFftTuning", seaFftTuning);
  return handle;
}
