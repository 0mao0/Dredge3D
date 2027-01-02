import * as Cesium from "cesium";
import type { SkyEnvironmentSource } from "../../core/context";
import { hemisphereSource } from "../../core/environmentMapping";
import { debugHook } from "../../core/debug";

/** 复用天空 shader 和参数生成半球环境图，不修改主相机，也不递归渲染场景。 */
export function createSkyEnvironment(
  scene: Cesium.Scene,
  atmosphere: Cesium.PostProcessStage,
  clouds: Cesium.PostProcessStage,
  origin: Cesium.Cartesian3,
  up: Cesium.Cartesian3,
  sunDirectionWC: () => Cesium.Cartesian3,
  isSeaOn: () => boolean,
  sunColor?: () => Cesium.Cartesian3,
): SkyEnvironmentSource & { dispose(): void; invalidate(): void } {
  const C = Cesium as unknown as Record<string, any>;
  const context = (scene as any).context;
  const textures: any[] = [], commands: any[] = [];
  let ready = false, disposed = false, lastMs = -Infinity;
  // 512×256 半球环境贴图：既保证水下斯涅尔窗近距仰视时蓝天白云清晰无马赛克块，
  // 配合 1 Hz 烘焙与独立步数上限又只占用极低 GPU 时间。
  const stats = { updates: 0, width: 512, height: 256 };
  /** 固定纹理引用；横向周期平铺，天顶和地平线纵向钳制。 */
  function texture(source?: HTMLCanvasElement) {
    const tex = new C.Texture({
      context, ...(source ? { source } : { width: stats.width, height: stats.height }),
      pixelFormat: C.PixelFormat.RGBA, pixelDatatype: C.PixelDatatype.UNSIGNED_BYTE,
      sampler: new C.Sampler({
        wrapS: C.WebGLConstants.REPEAT, wrapT: C.WebGLConstants.CLAMP_TO_EDGE,
        minificationFilter: C.TextureMinificationFilter.LINEAR,
        magnificationFilter: C.TextureMagnificationFilter.LINEAR,
      }),
    });
    textures.push(tex);
    return tex;
  }
  const blank = document.createElement("canvas");
  blank.width = blank.height = 1;
  blank.getContext("2d")!.fillStyle = "#60788a";
  blank.getContext("2d")!.fillRect(0, 0, 1, 1);
  const fallback = texture(blank), atmoTex = texture(), cloudTex = texture(), output = texture();
  const canvasTextures = new Map<HTMLCanvasElement, any>();
  /** PostProcess 的回调值照常热读，canvas 只上传一次并由环境系统独立拥有。 */
  function uniforms(stage: Cesium.PostProcessStage): Record<string, () => unknown> {
    const result: Record<string, () => unknown> = {
      colorTexture: () => fallback, depthTexture: () => fallback,
      u_envOrigin: () => origin, u_envUp: () => up,
      u_envSunDirectionWC: sunDirectionWC,
    };
    for (const [key, value] of Object.entries(stage.uniforms)) {
      if (value instanceof HTMLCanvasElement) {
        if (!canvasTextures.has(value)) canvasTextures.set(value, texture(value));
        result[key] = () => canvasTextures.get(value);
      } else if (typeof value === "function") {
        // 回调里也可能返回 canvas（云烘图实例的大气占位输入）——同样转纹理
        const fn = value as () => unknown;
        result[key] = () => {
          const v = fn();
          if (v instanceof HTMLCanvasElement) {
            if (!canvasTextures.has(v)) canvasTextures.set(v, texture(v));
            return canvasTextures.get(v);
          }
          return v;
        };
      } else result[key] = () => value;
    }
    return result;
  }
  commands.push(new C.ComputeCommand({
    fragmentShaderSource: hemisphereSource(atmosphere.fragmentShader),
    outputTexture: atmoTex, uniformMap: uniforms(atmosphere), persists: true,
  }));
  commands.push(new C.ComputeCommand({
    fragmentShaderSource: hemisphereSource(clouds.fragmentShader),
    outputTexture: cloudTex, uniformMap: uniforms(clouds), persists: true,
  }));
  commands.push(new C.ComputeCommand({
    fragmentShaderSource: `uniform sampler2D u_atmo; uniform sampler2D u_cloud;
      in vec2 v_textureCoordinates;
      void main() {
        vec4 a = texture(u_atmo, v_textureCoordinates);
        vec4 c = texture(u_cloud, v_textureCoordinates);
        // RGB remains sky radiance; alpha carries directional cloud transmission.
        out_FragColor = vec4(a.rgb * (1.0 - c.a) + c.rgb, 1.0 - c.a);
      }`,
    outputTexture: output, uniformMap: { u_atmo: () => atmoTex, u_cloud: () => cloudTex }, persists: true,
  }));
  const off = scene.preRender.addEventListener(() => {
    const now = performance.now(), engine = (scene as any)._computeEngine;
    if (disposed || !isSeaOn() || !engine || now - lastMs < 1500) return;
    for (const cmd of commands) engine.execute(cmd);
    ready = true;
    lastMs = now;
    stats.updates++;
  });
  debugHook("__waterEnvironment", { texture: output, stats });
  return {
    get texture() { return output; },
    get ready() { return ready && !disposed; },
    up,
    get sunColor() { return sunColor?.(); },
    /** 跨区重锚后延迟约 180 ms 错峰重烘当地天空环境图，避免与水面网格重建/首波瓦片同帧爆发卡顿。 */
    invalidate() {
      lastMs = ready ? performance.now() - 1320 : -Infinity;
    },
    /** 只释放自有对象；调用方须先移除水面消费者，再销毁天空。 */
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      for (const cmd of commands) if (cmd.shaderProgram && !cmd.shaderProgram.isDestroyed()) cmd.shaderProgram.destroy();
      for (const tex of textures) if (!tex.isDestroyed()) tex.destroy();
      atmosphere.destroy();
      clouds.destroy();
    },
  };
}
