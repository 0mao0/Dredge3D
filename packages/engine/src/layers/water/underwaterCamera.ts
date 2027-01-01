import * as Cesium from "cesium";
import type { BedElevAt } from "./underwater";

/**
 * 水下专属相机交互控制器（自动接管、出水即交还，不改动外部引擎框架）：
 * - 根治 Cesium 原生球面相机在水下仰视/平视时因拾取不到 z=0 地球椭球而“鼠标一动就弹飞出海面”的问题；
 * - 水下交互语义：
 *   1. 左键拖拽：原地平滑环视（Yaw / Pitch，锁定 Roll = 0，高度纹丝不动）；
 *   2. 右键拖拽（或 Shift + 左键）：水下水平漫游平移（前后左右轻柔巡游）；
 *   3. 鼠标滚轮：精准柔和的前进/后退（带水下软顶棚保护，不会意外冲破海面）；
 *   4. Alt + 滚轮 或 键盘 Q/E：调节水深（向上越过水面自动破水而出并无缝交还 Cesium 水上交互）；
 *   5. 键盘 W/A/S/D：水下水平自由游动。
 */

interface SavedControllerFlags {
  enableRotate: boolean;
  enableTilt: boolean;
  enableZoom: boolean;
  enableTranslate: boolean;
  enableLook: boolean;
}

/** 钳制水下安全深度：防止钻入海底或意外冲破海面（主动上浮破水时放行顶棚）。 */
export function clampUnderwaterAltitude(
  height: number,
  waterZ: number,
  bedZ: number | null,
  allowBreakSurface: boolean,
): number {
  const floor = bedZ !== null ? bedZ + 0.9 : waterZ - 40;
  const ceiling = allowBreakSurface ? Infinity : waterZ - 0.45;
  return Math.min(Math.max(height, floor), Math.max(floor, ceiling));
}

/** 安装水下专属相机控制器；返回状态查询与卸载函数。 */
export function installUnderwaterCameraController(
  viewer: Cesium.Viewer,
  isSeaOn: () => boolean,
  waterZ: () => number,
  bedElevAt: BedElevAt,
) {
  const scene = viewer.scene;
  const canvas = scene.canvas;
  const ctl = scene.screenSpaceCameraController;

  let active = false;
  let savedFlags: SavedControllerFlags | null = null;
  let dragMode: "none" | "look" | "pan" = "none";
  let lastX = 0;
  let lastY = 0;

  // 阻尼速度累积器（弧度 / 米）
  let velYaw = 0;
  let velPitch = 0;
  let velForward = 0;
  let velRight = 0;
  let velUp = 0;
  let allowSurfaceBreak = false;

  const pressedKeys = new Set<string>();
  const enuMatrix = new Cesium.Matrix4();
  const eastVec = new Cesium.Cartesian3();
  const northVec = new Cesium.Cartesian3();
  const upVec = new Cesium.Cartesian3();
  const moveDelta = new Cesium.Cartesian3();
  const nextPos = new Cesium.Cartesian3();
  const col4 = new Cesium.Cartesian4();

  const isTypingTarget = (target: EventTarget | null): boolean => {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
  };

  /** 进入水下：暂存并禁用 Cesium 原生球面拖拽/缩放，防止一动鼠标就把相机甩出海面。 */
  const activate = (): void => {
    if (active) return;
    active = true;
    savedFlags = {
      enableRotate: ctl.enableRotate,
      enableTilt: ctl.enableTilt,
      enableZoom: ctl.enableZoom,
      enableTranslate: ctl.enableTranslate,
      enableLook: ctl.enableLook,
    };
    ctl.enableRotate = false;
    ctl.enableTilt = false;
    ctl.enableZoom = false;
    ctl.enableTranslate = false;
    ctl.enableLook = false;
  };

  /** 离开水下：立即 100% 恢复 Cesium 原生球面交互并清空水下阻尼惯性。 */
  const deactivate = (): void => {
    if (!active) return;
    active = false;
    dragMode = "none";
    velYaw = 0;
    velPitch = 0;
    velForward = 0;
    velRight = 0;
    velUp = 0;
    allowSurfaceBreak = false;
    pressedKeys.clear();
    if (savedFlags) {
      ctl.enableRotate = savedFlags.enableRotate;
      ctl.enableTilt = savedFlags.enableTilt;
      ctl.enableZoom = savedFlags.enableZoom;
      ctl.enableTranslate = savedFlags.enableTranslate;
      ctl.enableLook = savedFlags.enableLook;
      savedFlags = null;
    }
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (!active) return;
    if (e.button === 0 && !e.shiftKey) {
      dragMode = "look";
    } else if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
      dragMode = "pan";
    } else {
      return;
    }
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };

  const onPointerMove = (e: PointerEvent): void => {
    if (!active || dragMode === "none") return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (dragMode === "look") {
      // 左键原地环视：温和跟手，不改相机位置与高度
      velYaw -= dx * 0.0036;
      velPitch += dy * 0.0032;
    } else if (dragMode === "pan") {
      // 右键/Shift+左键水平漫游平移
      velRight -= dx * 0.045;
      velForward += dy * 0.045;
      allowSurfaceBreak = false;
    }
    e.preventDefault();
  };

  const onPointerUp = (e: PointerEvent): void => {
    if (dragMode === "none") return;
    dragMode = "none";
    if (canvas.hasPointerCapture?.(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
  };

  const onWheel = (e: WheelEvent): void => {
    if (!active) return;
    e.preventDefault();
    const dir = Math.sign(e.deltaY);
    if (dir === 0) return;
    if (e.altKey) {
      // Alt + 滚轮：主动升降深度，向上可平滑破水而出
      velUp -= dir * 0.95;
      allowSurfaceBreak = dir < 0;
    } else {
      // 普通滚轮：温和精准水平推进/后退，绝不意外飞出海面
      velForward -= dir * 1.65;
      allowSurfaceBreak = false;
    }
  };

  const onContextMenu = (e: MouseEvent): void => {
    if (active) e.preventDefault();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (!active || isTypingTarget(e.target)) return;
    const k = e.key.toLowerCase();
    if (k === "w" || k === "a" || k === "s" || k === "d" || k === "q" || k === "e" || k === " ") {
      pressedKeys.add(k);
    }
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    pressedKeys.delete(e.key.toLowerCase());
  };

  const onWindowBlur = (): void => {
    dragMode = "none";
    pressedKeys.clear();
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onWindowBlur);

  let lastMs = performance.now();
  const offUpdate = scene.preUpdate.addEventListener(() => {
    const now = performance.now();
    const dt = Math.min((now - lastMs) * 0.001, 0.05);
    lastMs = now;

    const cam = viewer.camera;
    const carto = cam.positionCartographic;
    const wz = waterZ();
    const shouldOwn = isSeaOn() && carto.height < wz - 0.15;

    if (shouldOwn && !active) activate();
    else if (!shouldOwn && active) deactivate();
    if (!active) return;

    // 键盘持续漫游增量
    const keySpeed = 6.5 * dt;
    if (pressedKeys.has("w")) { velForward += keySpeed; allowSurfaceBreak = false; }
    if (pressedKeys.has("s")) { velForward -= keySpeed; allowSurfaceBreak = false; }
    if (pressedKeys.has("d")) { velRight += keySpeed; allowSurfaceBreak = false; }
    if (pressedKeys.has("a")) { velRight -= keySpeed; allowSurfaceBreak = false; }
    if (pressedKeys.has("q")) { velUp -= keySpeed * 0.75; allowSurfaceBreak = false; }
    if (pressedKeys.has("e") || pressedKeys.has(" ")) { velUp += keySpeed * 0.75; allowSurfaceBreak = true; }

    const hasMotion =
      Math.abs(velYaw) > 1e-5 ||
      Math.abs(velPitch) > 1e-5 ||
      Math.abs(velForward) > 1e-4 ||
      Math.abs(velRight) > 1e-4 ||
      Math.abs(velUp) > 1e-4;
    if (!hasMotion) return;

    // 指数阻尼：既跟手又自带水下柔和流体惯性
    const blend = 1 - Math.exp(-14 * dt);
    const stepYaw = velYaw * blend;
    const stepPitch = velPitch * blend;
    const stepFwd = velForward * blend;
    const stepRight = velRight * blend;
    const stepUp = velUp * blend;
    velYaw -= stepYaw;
    velPitch -= stepPitch;
    velForward -= stepFwd;
    velRight -= stepRight;
    velUp -= stepUp;

    const nextHeading = cam.heading + stepYaw;
    const maxPitch = Cesium.Math.toRadians(80);
    const nextPitch = Cesium.Math.clamp(cam.pitch + stepPitch, -maxPitch, maxPitch);

    // 在当前位置局部 ENU 平面计算水平前向/右向位移，杜绝带俯仰推进把相机顶出海面
    Cesium.Transforms.eastNorthUpToFixedFrame(cam.positionWC, Cesium.Ellipsoid.WGS84, enuMatrix);
    Cesium.Matrix4.getColumn(enuMatrix, 0, col4);
    Cesium.Cartesian3.fromElements(col4.x, col4.y, col4.z, eastVec);
    Cesium.Matrix4.getColumn(enuMatrix, 1, col4);
    Cesium.Cartesian3.fromElements(col4.x, col4.y, col4.z, northVec);
    Cesium.Matrix4.getColumn(enuMatrix, 2, col4);
    Cesium.Cartesian3.fromElements(col4.x, col4.y, col4.z, upVec);

    const sinH = Math.sin(nextHeading);
    const cosH = Math.cos(nextHeading);
    // ENU 水平前向 = East * sin(heading) + North * cos(heading)；右向 = East * cos(heading) - North * sin(heading)
    const eastStep = sinH * stepFwd + cosH * stepRight;
    const northStep = cosH * stepFwd - sinH * stepRight;
    Cesium.Cartesian3.fromElements(
      eastVec.x * eastStep + northVec.x * northStep + upVec.x * stepUp,
      eastVec.y * eastStep + northVec.y * northStep + upVec.y * stepUp,
      eastVec.z * eastStep + northVec.z * northStep + upVec.z * stepUp,
      moveDelta,
    );
    Cesium.Cartesian3.add(cam.positionWC, moveDelta, nextPos);
    const nextCarto = Cesium.Ellipsoid.WGS84.cartesianToCartographic(nextPos);
    if (!nextCarto) return;

    const lonDeg = Cesium.Math.toDegrees(nextCarto.longitude);
    const latDeg = Cesium.Math.toDegrees(nextCarto.latitude);
    const bedZ = bedElevAt(lonDeg, latDeg);
    const clampedH = clampUnderwaterAltitude(nextCarto.height, wz, bedZ, allowSurfaceBreak);
    if (allowSurfaceBreak && clampedH >= wz - 0.15) {
      // 用户主动上浮破水：越过水面并准备交还 Cesium 原生水上交互
      allowSurfaceBreak = false;
    }

    cam.setView({
      destination: Cesium.Cartesian3.fromRadians(nextCarto.longitude, nextCarto.latitude, clampedH),
      orientation: {
        heading: nextHeading,
        pitch: nextPitch,
        roll: 0,
      },
    });
  });

  return {
    /** 当前是否处于水下专属相机接管模式。 */
    isActive: () => active,
    /** 卸载事件监听与每帧同步，恢复 Cesium 原生相机交互开关。 */
    dispose() {
      offUpdate();
      deactivate();
      canvas.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    },
  };
}
