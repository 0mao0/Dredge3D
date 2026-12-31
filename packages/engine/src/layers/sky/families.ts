/**
 * cloud-lab 云族雕刻与散射改进（技法移植）。
 *
 * 来源：github.com/lovisdotio/cloud-lab（作者 Lovis Odin），volume.glsl / trace.glsl / bake.glsl。
 * 获许可使用（口头，2026-12-13）；书面确认前不对外再分发。
 *
 * 移植契约（三条易断的隐式约定，改这里前先看）：
 * 1. 通道语义：侵蚀图集 R=四倍频 value fbm、GBA=三枚独立抖动 Worley；
 *    cell() 权重 (.64, .265, .095)、零点 -0.485 逐字搬运，不重新拟合。
 * 2. 单位换算：cloud-lab 全公里局部系。移植分支入参 fp = vec3(enu.x/1000,
 *    hFrac×FAM_SPAN_Y[kind], enu.y/1000)；FAM_SPAN_Y 是各族原始竖向跨度（km），
 *    使原文垂直阈值（积雨云冰纤 y>7km、云海平顶 1.26km 等）保持原义。
 * 3. 归一保留：雕刻作用于门限前带符号标量 t=(billow-lo)/softness，再走现有
 *    smoothstep 门限；family=0（auto）走原路径，零回归。
 */

// 元数据与常量在 config/skyFamilies（面板与云层共用，依赖门禁禁止 config→layers 边）；
// 这里 re-export 供云层与单测从同一入口取用。
export {
  CLOUD_FAMILIES,
  FAMILY_SPAN_Y_KM,
  LIGHT_MARCH,
  PHASE_BASE,
  PHASE_LOBES,
  familyKind,
  lightMarchSteps,
  type CloudFamilyMeta,
} from "../../config/skyFamilies";

/**
 * 云族雕刻 GLSL。由 clouds.ts 拼进 CLOUD_SHAPE_GLSL（主云/云影共用），
 * 因此只允许依赖 GLSL_MATH 与 CLOUD_SHAPE_GLSL 自身已声明的 uniform。
 */
export const FAMILY_GLSL = /* glsl */ `
uniform sampler2D uErosionTex;
uniform float uFamily;     // 0=auto/混合，1..8 对应族 kind 0..7
uniform float uSculpt;     // 雕刻强度 0..2
uniform float uLightSteps; // 指数间距光可见性步数；0=回退固定 4 偏移（低画质档）

// 侵蚀噪声链 cell()：cloud-lab volume.glsl 逐字（GBA=三枚抖动 Worley，零点 -0.485）
float famCell(vec4 a) {
  return dot(a.gba, vec3(0.64, 0.265, 0.095)) - 0.485;
}

// 各族原始竖向跨度（km）：把原文垂直阈值换算到本云壳 hFrac 语义
const float FAM_SPAN_Y[8] = float[8](7.5, 14.0, 9.0, 8.0, 9.0, 6.0, 12.0, 7.0);

vec4 famNoise(vec3 uvw) {
  return sample3DAtlas(uErosionTex, uvw, 8.0, 128.0);
}

// 移植分支入参坐标：km 水平 + 按族跨度换算的竖向（契约 2）
vec3 familyFrame(vec3 enu, float hFrac) {
  int kind = int(uFamily + 0.5) - 1;
  return vec3(enu.x * 0.001, hFrac * FAM_SPAN_Y[kind], enu.y * 0.001);
}

// 四级扭曲采样链：cloud-lab m/a/b/c（fp 为公里系坐标）
void famChain(vec3 fp, out vec4 m, out vec4 a, out vec4 b, out vec4 c) {
  m = famNoise(fp * 0.077);
  a = famNoise(fp * 0.147 + 0.064 * (m.brg - 0.5));
  b = famNoise(fp * 0.359 + 0.046 * (a.rab - 0.5));
  c = famNoise(fp * 0.782 + 0.041 * (b.rga - 0.5));
}

// 族域扭曲：加在基础采样 uvw 上的偏移（uvw 单位），弯折云体大形
vec3 familyWarp(int kind, vec3 fp) {
  vec3 off = vec3(0.0);
  float x = fp.x;
  float z = fp.z;
  float y = fp.y;
  if (kind == 2) {
    // 卷云：原文弯曲扫掠（curve 与水平位移），拉成丝缕状
    float curve = 0.24 * sin(0.75 * x + 0.48 * z) + 0.27 * sin(z * 0.8);
    off.z += curve * 0.055;
    off.x += 0.21 * x * 0.012;
  } else if (kind == 3) {
    // 荚状云：原文浅碗曲率 q.y += .019x²+.01z²+.032sin(1.72x)
    off.z += (0.019 * x * x + 0.01 * z * z + 0.032 * sin(1.72 * x)) * 0.16;
  } else if (kind == 5) {
    // 层积云：竖向压扁成平铺 deck
    off.z += y * 0.085;
  } else if (kind == 1) {
    // 积雨云：顶部冰砧水平外推（原文 p.y>7km 换算成跨度比例后仍用原阈值）
    float k = smoothstep(7.0, 8.3, y);
    vec2 rad = vec2(x, z);
    float rl = max(length(rad), 1e-3);
    off.xy += (rad / rl) * k * 0.045;
  } else if (kind == 6) {
    // 超级单体：中气旋旋转，螺旋扭随半径
    float rl = length(vec2(x, z));
    float ang = 0.35 * sin(rl * 0.35);
    float cs = cos(ang);
    float sn = sin(ang);
    vec2 rot = vec2(cs * x - sn * z, sn * x + cs * z);
    off.xy += (rot - vec2(x, z)) * 0.35;
  }
  return off;
}

// 族细节：作用于带符号门限标量 t 的加/减项（调用处整体乘 uSculpt）
float familyDetail(int kind, vec3 fp, vec4 m, vec4 a, vec4 b, vec4 c) {
  float x = fp.x;
  float z = fp.z;
  float y = fp.y;
  if (kind == 0) {
    // 积云：主体起伏＋干空气裂隙（原文 ch/cleft 双通道掏 pocket）
    float t = 0.58 * (m.r - 0.5) + 0.52 * famCell(a) + 0.23 * (a.r - 0.5);
    t += 0.43 * famCell(b) + 0.275 * famCell(c) + 0.24 * (b.r - 0.5) - 0.045;
    vec2 gap = vec2(x - (0.48 + 0.27 * sin(1.8 * z)),
                    y - (1.99 + 0.24 * sin(1.47 * z) + 0.15 * x));
    float ch = length(gap * vec2(0.91, 1.24)) - 0.54 - 0.18 * sin(z * 2.1);
    float cleft = length(vec2(y - 1.99 + 0.26 * (a.g - 0.5),
                              z - 0.6 * x + 0.34 * (m.r - 0.5))) - 0.48;
    return min(t, min(ch + 0.56 * (a.r - 0.5) + 0.31 * famCell(b) + 0.17 * famCell(c), cleft));
  }
  if (kind == 1) {
    // 积雨云：主体起伏＋顶部冰纤（原文 p.y>7km 阈值，fp.y 已按族跨度换算）
    float t = 0.58 * (m.r - 0.5) + 0.52 * famCell(a) + 0.23 * (a.r - 0.5);
    t += 0.43 * famCell(b) + 0.275 * famCell(c) + 0.24 * (b.r - 0.5) - 0.045;
    vec4 ice = famNoise(vec3(x, y, z) * vec3(0.038, 0.58, 0.21) + 0.044 * (a.grb - 0.5));
    t += smoothstep(7.0, 8.3, y) * (0.53 * (ice.r - 0.5) + 0.39 * famCell(ice));
    return t;
  }
  if (kind == 2) {
    // 卷云：丝缕＋纤维线（原文 tails/fibres 权重链）
    return 0.48 * (a.r - 0.5) + 0.26 * famCell(a) + 0.18 * famCell(b) + 0.16 * (b.r - 0.5);
  }
  if (kind == 3) {
    // 荚状云：光滑透镜体，只留浅起伏
    return 0.079 * (m.r - 0.5) + 0.049 * famCell(b) + 0.033 * famCell(c);
  }
  if (kind == 4) {
    // 乳状云：主体起伏＋云底袋状下垂（原文侵蚀权重链）
    float t = 0.25 * (m.r - 0.5) + 0.106 * famCell(a) + 0.06 * famCell(b) + 0.053 * famCell(c);
    t += 0.22 * famCell(a) * smoothstep(0.45, 0.05, y / FAM_SPAN_Y[4]);
    return t;
  }
  if (kind == 5) {
    // 层积云：平铺 deck 碎行
    return 0.18 * (m.r - 0.5) + 0.16 * famCell(a);
  }
  if (kind == 6) {
    // 超级单体：螺旋带起伏（原文 band/shelf 权重链）
    float rl = length(vec2(x, z));
    float spin = atan(z, x);
    float band = y + 0.17 * rl + 0.39 * sin(spin * 2.0 + rl * 0.61);
    float shelf = 0.32 - abs(fract(0.81 * band + 0.13 * sin(spin)) - 0.5);
    return 0.38 * (a.r - 0.5) + 0.28 * famCell(b) + 0.182 * famCell(c)
         + 0.21 * (b.r - 0.5) - 0.018 + 0.10 * (shelf - 0.16);
  }
  // 云海：平顶由 familySeaCut 陡切，这里只留浅起伏
  return 0.30 * (m.r - 0.5) + 0.22 * famCell(a);
}

// 云海平顶：原文 sea=1.26+…−p.y 的上界面，换算成 t 标量上的陡切（km→t 斜率 6）
float familySeaCut(float y) {
  return (1.26 - y) * 6.0;
}
`;

/**
 * 散射改进 GLSL：背阳肩降（trace.glsl 逐字）。
 * openSky 用云上方光厚代理（exp(-1.6·odAbove)）替代原文烘焙的天空锥开度。
 */
export const SCATTER_GLSL = /* glsl */ `
float cloudShoulder(float mu, float openSky) {
  float back = smoothstep(0.03, 0.91, -mu);
  float relief = mix(0.42, 1.0, openSky);
  return mix(1.0, 0.49 * relief + 0.06, back);
}
`;