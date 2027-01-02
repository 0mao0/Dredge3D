import * as Cesium from "cesium";
import {
  MAP_PROVIDERS,
  assetLayerRuntimeId,
  coastalScenePreset,
  SKY_CONTROLS, SKY_GROUPS, UNDERWATER_CONTROLS, WATER_CONTROLS,
  writeUnderwaterDefaults, writeWaterDefaults,
  type AtmosphereLayer, type EngineHandle, type MapLayer, type MapProviderId, type SkyControl, type WaterControl,
  type WaterLayer, type WaterTunables, type UnderwaterTunables, type UnderwaterColorDefaults,
} from "@dredge3d/engine";

/** 一行控件：refresh 重读当前值；cond 为假时整行隐藏（visibleWhen 联动）。 */
interface Row {
  el: HTMLElement;
  refresh: () => void;
  cond?: () => boolean;
}

function hexOf(rgb: number[]): string {
  const to = (v: number): string =>
    Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0");
  return `#${to(rgb[0])}${to(rgb[1])}${to(rgb[2])}`;
}

function rgbOf(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** 底部居中提示条；复用同一个 DOM 节点。 */
function ensureToast(): (msg: string) => void {
  let node = document.getElementById("toast");
  if (!node) {
    node = document.createElement("div");
    node.id = "toast";
    document.body.append(node);
  }
  const el = node;
  let timer = 0;
  return (msg: string) => {
    el.textContent = msg;
    el.classList.add("show");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => el.classList.remove("show"), 1600);
  };
}

/** 右侧参数面板：4 张折叠卡，schema 驱动生成控件行。 */
export function renderPanel(handle: EngineHandle): void {
  const host = document.getElementById("panel");
  const sky = handle.layers.entry("atmosphere")?.layer as AtmosphereLayer | undefined;
  const water = handle.layers.entry("water")?.layer as WaterLayer | undefined;
  if (!host || !sky || !water) return;

  const showToast = ensureToast();
  const rows: Row[] = [];
  const headSyncs: (() => void)[] = [];
  const refreshAll = (): void => {
    for (const row of rows) {
      row.refresh();
      row.el.style.display = row.cond && !row.cond() ? "none" : "";
    }
    for (const sync of headSyncs) sync();
  };

  const sceneContent = handle.ctx.repo.scene();
  /**
   * 平滑飞往指定机位；可选同步切换卫星底图显隐与飞行时长。
   * 水线/水下机位关闭碰撞检测并放开最小缩放距离，水面及以上保持 1.5 m 护栏。
   */
  const flyToCamera = (
    cam: { destination: number[]; heading: number; pitch: number; roll: number },
    opts?: { map?: boolean; duration?: number },
  ): void => {
    const ctl = handle.viewer.scene.screenSpaceCameraController;
    const rawZ = cam.destination[2];
    const isSub = rawZ <= 1.0;
    const waterZ = handle.ctx.hydrology?.waterZ?.() ?? 0.0;
    // 水线及水下机位以实时海面 waterZ 为基准，确保任意潮位/安全基线下均精准落到水线或水下。
    const targetZ = isSub ? waterZ + rawZ : rawZ;
    ctl.enableCollisionDetection = !isSub;
    ctl.minimumZoomDistance = isSub ? -20000 : 1.5;
    if (opts?.map !== undefined) {
      handle.layers.setVisible("map", opts.map);
      refreshAll();
    }
    const dest = Cesium.Cartesian3.fromDegrees(cam.destination[0], cam.destination[1], targetZ);
    const orientation = {
      heading: Cesium.Math.toRadians(cam.heading),
      pitch: Cesium.Math.toRadians(cam.pitch),
      roll: Cesium.Math.toRadians(cam.roll),
    };
    const curCarto = handle.viewer.camera.positionCartographic;
    const curH = curCarto ? curCarto.height : 0;
    const distM = Cesium.Cartesian3.distance(handle.viewer.camera.positionWC, dest);
    // 跨区域（>50km，如海南/崇明/山区→水下）直达目标，避免抛上近千公里外太空反复拉瓦片与重烘天空。
    if (isSub && distM > 50000) {
      handle.viewer.camera.cancelFlight();
      handle.viewer.camera.setView({ destination: dest, orientation });
      return;
    }
    // 水下机位互切（如海底↔水下）贴水下弧线平移，避免抛上 4km 高空触发天空管线开关与二次卡顿；
    // 近距海面入水压低抛物线并缩短时长，实现利落入水过渡。
    const bothSub = isSub && curH < waterZ && rawZ < 0;
    const maximumHeight = bothSub && distM < 25000
      ? Math.min(waterZ - 0.5, Math.max(curH, targetZ) + 0.3)
      : isSub && distM < 15000
        ? Math.max(curH, targetZ) + 18
        : undefined;
    handle.viewer.camera.flyTo({
      destination: dest,
      orientation,
      duration: isSub ? Math.min(opts?.duration ?? 1.2, 0.9) : (opts?.duration ?? 1.6),
      ...(maximumHeight !== undefined ? { maximumHeight } : {}),
    });
  };

  // 箭头函数且定义在守卫之后：闭包才能继承 host 的非空收窄。
  // layerId 存在时卡头加图层开关复选框；checkbox 不放在 button 里（非法嵌套），卡头改 div 行。
  const makeCard = (title: string, layerId?: string): HTMLElement => {
    const root = document.createElement("section");
    root.className = "card";
    const headRow = document.createElement("div");
    headRow.className = "card-head";
    if (layerId) {
      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "layer-box";
      box.checked = handle.layers.entry(layerId)?.visible ?? true;
      box.addEventListener("change", () => handle.layers.setVisible(layerId, box.checked));
      headSyncs.push(() => {
        box.checked = handle.layers.entry(layerId)?.visible ?? false;
      });
      headRow.append(box);
    }
    const head = document.createElement("button");
    head.type = "button";
    head.className = "card-title";
    head.textContent = title;
    const body = document.createElement("div");
    body.className = "card-body";
    body.hidden = true;
    head.addEventListener("click", () => {
      body.hidden = !body.hidden;
      root.classList.toggle("open", !body.hidden);
    });
    headRow.append(head);
    root.append(headRow, body);
    host.append(root);
    return body;
  };

  function makeFooter(body: HTMLElement, save: () => boolean, reset: () => void): void {
    const foot = document.createElement("div");
    foot.className = "card-foot";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "保存";
    saveBtn.addEventListener("click", () => showToast(save() ? "已保存到本机" : "保存失败"));
    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.textContent = "恢复默认";
    resetBtn.addEventListener("click", () => {
      reset();
      refreshAll();
      showToast("已恢复默认");
    });
    foot.append(saveBtn, resetBtn);
    body.append(foot);
  }

  function rangeRow(parent: HTMLElement, label: string, opts: {
    get: () => number;
    set: (v: number) => void;
    min: number; max: number; step: number; precision: number;
    unit?: string; displayScale?: number; commit?: "input" | "change";
    cond?: () => boolean;
  }): Row {
    const el = document.createElement("label");
    el.className = "row";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    const val = document.createElement("span");
    val.className = "val";
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(opts.min);
    input.max = String(opts.max);
    input.step = String(opts.step);
    input.addEventListener(opts.commit ?? "input", () => {
      opts.set(Number(input.value));
      refreshAll();
    });
    const refresh = (): void => {
      input.value = String(opts.get());
      val.textContent = `${(opts.get() * (opts.displayScale ?? 1)).toFixed(opts.precision)}${opts.unit ?? ""}`;
    };
    el.append(name, val, input);
    parent.append(el);
    rows.push({ el, refresh, cond: opts.cond });
    return rows[rows.length - 1];
  }

  function selectRow(parent: HTMLElement, label: string, opts: {
    get: () => number;
    set: (v: number) => void;
    options: readonly { value: number; label: string }[];
    cond?: () => boolean;
  }): Row {
    const el = document.createElement("label");
    el.className = "row wide";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    const input = document.createElement("select");
    for (const option of opts.options) {
      const optionEl = document.createElement("option");
      optionEl.value = String(option.value);
      optionEl.textContent = option.label;
      input.append(optionEl);
    }
    input.addEventListener("change", () => {
      opts.set(Number(input.value));
      refreshAll();
    });
    const refresh = (): void => {
      input.value = String(opts.get());
    };
    el.append(name, input);
    parent.append(el);
    rows.push({ el, refresh, cond: opts.cond });
    return rows[rows.length - 1];
  }

  function colorRow(parent: HTMLElement, label: string, opts: {
    get: () => number[];
    set: (v: [number, number, number]) => void;
  }): Row {
    const el = document.createElement("label");
    el.className = "row wide";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    const input = document.createElement("input");
    input.type = "color";
    input.addEventListener("input", () => opts.set(rgbOf(input.value)));
    const refresh = (): void => {
      input.value = hexOf(opts.get());
    };
    el.append(name, input);
    parent.append(el);
    rows.push({ el, refresh });
    return rows[rows.length - 1];
  }

  /** 水位行：跟潮/手动下拉 + 数值滑杆；跟潮时滑杆禁用。 */
  function levelRow(parent: HTMLElement, label: string, opts: {
    get: () => number | null;
    set: (v: number | null) => void;
    min: number; max: number; step: number; precision: number; unit?: string;
  }): Row {
    const el = document.createElement("label");
    el.className = "row level";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    const mode = document.createElement("select");
    for (const [value, text] of [["auto", "跟潮"], ["manual", "手动"]]) {
      const optionEl = document.createElement("option");
      optionEl.value = value;
      optionEl.textContent = text;
      mode.append(optionEl);
    }
    const val = document.createElement("span");
    val.className = "val";
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(opts.min);
    input.max = String(opts.max);
    input.step = String(opts.step);
    let lastManual = 0;
    mode.addEventListener("change", () => {
      // 从跟潮切手动时滑杆上显示的就是 lastManual（refresh 已写入），0 也是合法水位。
      if (mode.value === "auto") opts.set(null);
      else opts.set(Number(input.value));
      refreshAll();
    });
    input.addEventListener("input", () => {
      opts.set(Number(input.value));
      refreshAll();
    });
    const refresh = (): void => {
      const current = opts.get();
      if (current === null) {
        mode.value = "auto";
        input.disabled = true;
        input.value = String(lastManual);
        val.textContent = "—";
      } else {
        mode.value = "manual";
        input.disabled = false;
        lastManual = current;
        input.value = String(current);
        val.textContent = `${current.toFixed(opts.precision)}${opts.unit ?? ""}`;
      }
    };
    el.append(name, mode, val, input);
    parent.append(el);
    rows.push({ el, refresh });
    return rows[rows.length - 1];
  }

  // 箭头函数且定义在守卫之后：闭包才能继承 water 的非空收窄。
  const addWaterRow = (parent: HTMLElement, control: WaterControl): void => {
    const get = (): Record<string, unknown> =>
      water.getWaterParams() as unknown as Record<string, unknown>;
    const patch = (p: Record<string, unknown>): void => {
      water.setWaterParams(p as Partial<WaterTunables>);
    };
    const vis = control.kind === "select" ? control.visibleWhen : undefined;
    const cond = vis
      ? (): boolean => Number(get()[vis.key] === true ? 1 : 0) === vis.equals
      : undefined;
    switch (control.kind) {
      case "range":
        rangeRow(parent, control.label, {
          get: (): number => Number(get()[control.key]), set: (v) => patch({ [control.key]: v }),
          min: control.min, max: control.max, step: control.step, precision: control.precision,
          unit: control.unit, displayScale: control.displayScale, commit: control.commit, cond,
        });
        break;
      case "select":
        selectRow(parent, control.label, {
          get: (): number => (get()[control.key] === true ? 1 : 0),
          set: (v) => patch({ [control.key]: v === 1 }),
          options: control.options, cond,
        });
        break;
      case "color":
        colorRow(parent, control.label, {
          get: (): number[] => get()[control.key] as number[],
          set: (v) => patch({ [control.key]: v }),
        });
        break;
      case "level":
        levelRow(parent, control.label, {
          get: (): number | null => get()[control.key] as number | null,
          set: (v) => patch({ [control.key]: v }),
          min: control.min, max: control.max, step: control.step,
          precision: control.precision, unit: control.unit,
        });
        break;
    }
  };

  const addUnderwaterRow = (parent: HTMLElement, control: WaterControl): void => {
    const get = (): Record<string, unknown> =>
      water.getUnderwaterParams() as unknown as Record<string, unknown>;
    const patch = (p: Record<string, unknown>): void => {
      water.setUnderwaterParams(p as Partial<UnderwaterTunables>);
    };
    switch (control.kind) {
      case "range":
        rangeRow(parent, control.label, {
          get: (): number => Number(get()[control.key]), set: (v) => patch({ [control.key]: v }),
          min: control.min, max: control.max, step: control.step, precision: control.precision,
          unit: control.unit, displayScale: control.displayScale, commit: control.commit,
        });
        break;
      case "color":
        colorRow(parent, control.label, {
          get: (): number[] => get()[control.key] as number[],
          set: (v) => patch({ [control.key]: v }),
        });
        break;
      default:
        break;
    }
  };

  // ---- 时刻卡：小时滑杆 + 「现在+3h」，广播给各层 setEnvTime ----
  const timeBody = makeCard("时刻");
  const fmtHour = (v: number): string => {
    const h = Math.floor(v);
    const m = Math.round((v - h) * 60);
    return m === 60
      ? `${String(h + 1).padStart(2, "0")}:00`
      : `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  };
  const hourVal = document.createElement("span");
  hourVal.className = "val";
  const hourInput = document.createElement("input");
  hourInput.type = "range";
  hourInput.min = "0";
  hourInput.max = "24";
  hourInput.step = "0.1";
  const applyHour = (v: number): void => {
    hourInput.value = String(v);
    hourVal.textContent = fmtHour(v);
    handle.layers.broadcastEnvTime(v);
  };
  hourInput.addEventListener("input", () => applyHour(Number(hourInput.value)));
  const hourRow = document.createElement("label");
  hourRow.className = "row";
  const hourName = document.createElement("span");
  hourName.className = "name";
  hourName.textContent = "时刻";
  hourRow.append(hourName, hourVal, hourInput);
  const nowRow = document.createElement("div");
  nowRow.className = "row wide";
  const nowBtn = document.createElement("button");
  nowBtn.type = "button";
  nowBtn.textContent = "现在 +3h";
  nowBtn.addEventListener("click", () => applyHour((new Date().getUTCHours() + 8 + 3) % 24));
  nowRow.append(nowBtn);
  timeBody.append(hourRow, nowRow);
  applyHour(handle.ctx.repo.scene().demo.hourLocal);

  // ---- 天空两卡：clouds / atmosphere 共用 sky 覆盖档；卡头开关绑同名图层 ----
  for (const scope of ["clouds", "atmosphere"] as const) {
    const controls = SKY_CONTROLS.filter((control) => control.scope === scope);
    const title = scope === "clouds" ? "云层" : "大气";
    const body = makeCard(title, scope);
    for (const group of SKY_GROUPS) {
      const inGroup = controls.filter((control) => control.group === group.id);
      if (!inGroup.length) continue;
      const heading = document.createElement("div");
      heading.className = "group";
      heading.textContent = group.label;
      body.append(heading);
      for (const control of inGroup as SkyControl[]) {
        const get = (): number => sky.getSkyValue(scope, control.key);
        const set = (v: number): void => { sky.setSkyValue(scope, control.key, v); };
        // 属性收窄不进闭包：先落局部常量。
        const vw = control.visibleWhen;
        const cond = vw
          ? (): boolean => sky.getSkyValue(vw.scope, vw.key) === vw.equals
          : undefined;
        if (control.kind === "range") {
          rangeRow(body, control.label, {
            get, set, min: control.min, max: control.max, step: control.step,
            precision: control.precision, unit: control.unit, displayScale: control.displayScale,
            commit: control.commit, cond,
          });
        } else {
          selectRow(body, control.label, { get, set, options: control.options, cond });
        }
      }
    }
    makeFooter(body, () => sky.overwriteSkyParameters(), () => sky.resetSkyParameters());
  }

  // ---- 水上 / 水下两卡 ----
  const waterBody = makeCard("水上", "water");
  for (const control of WATER_CONTROLS) {
    addWaterRow(waterBody, control);
  }
  makeFooter(waterBody,
    () => writeWaterDefaults(water.getWaterParams()),
    () => water.resetWaterParams(),
  );
  const underwaterBody = makeCard("水下");
  const diveRow = document.createElement("div");
  diveRow.className = "card-foot";
  const diveBtn = document.createElement("button");
  diveBtn.type = "button";
  diveBtn.textContent = "潜到水下";
  diveBtn.addEventListener("click", () => {
    applyCoastalPreset("sub");
    flyToCamera(sceneContent.cameras.sub, { map: false });
  });
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.textContent = "回到海面";
  backBtn.addEventListener("click", () => {
    applyCoastalPreset("sea");
    flyToCamera(sceneContent.cameras.sea, { map: false });
  });
  diveRow.append(diveBtn, backBtn);
  underwaterBody.append(diveRow);
  for (const control of UNDERWATER_CONTROLS) {
    addUnderwaterRow(underwaterBody, control);
  }
  makeFooter(underwaterBody,
    () => writeUnderwaterDefaults(pickUnderwater(water.getUnderwaterParams())),
    () => water.resetUnderwaterParams(),
  );

  // ---- 底图卡：卡头复选框控制底图显隐，下拉切换底图源，并放出着色/大气散射/雾/精细度参数 ----
  const mapLayerObj = handle.layers.entry("map")?.layer as MapLayer | undefined;
  if (mapLayerObj) {
    const mapBody = makeCard("底图", "map");
    const mapParams = () => mapLayerObj.getMapParams();
    const addGroup = (text: string): void => {
      const heading = document.createElement("div");
      heading.className = "group";
      heading.textContent = text;
      mapBody.append(heading);
    };

    addGroup("底图 · 来源与精细度");
    const providerRow = document.createElement("label");
    providerRow.className = "row wide";
    const providerName = document.createElement("span");
    providerName.className = "name";
    providerName.textContent = "底图源";
    const providerSelect = document.createElement("select");
    for (const provider of MAP_PROVIDERS) {
      const option = document.createElement("option");
      option.value = provider.id;
      option.textContent = provider.label;
      providerSelect.append(option);
    }
    providerSelect.addEventListener("change", () => {
      mapLayerObj.setMapParams({ provider: providerSelect.value as MapProviderId });
      refreshAll();
    });
    const refreshProvider = (): void => {
      providerSelect.value = mapParams().provider;
    };
    providerRow.append(providerName, providerSelect);
    mapBody.append(providerRow);
    rows.push({ el: providerRow, refresh: refreshProvider });

    rangeRow(mapBody, "精细度 SSE", {
      get: () => mapParams().detailSse,
      set: (v) => mapLayerObj.setMapParams({ detailSse: v }),
      min: 1, max: 4, step: 0.1, precision: 1,
    });

    addGroup("底图 · 大气散射与雾霭");
    selectRow(mapBody, "地表大气散射", {
      get: () => (mapParams().groundAtmosphere ? 1 : 0),
      set: (v) => mapLayerObj.setMapParams({ groundAtmosphere: v === 1 }),
      options: [{ value: 1, label: "开" }, { value: 0, label: "关" }],
    });
    rangeRow(mapBody, "散射光照强度", {
      get: () => mapParams().atmoLightIntensity,
      set: (v) => mapLayerObj.setMapParams({ atmoLightIntensity: v }),
      min: 2, max: 24, step: 0.5, precision: 1,
    });
    rangeRow(mapBody, "大气饱和偏移", {
      get: () => mapParams().atmoSaturationShift,
      set: (v) => mapLayerObj.setMapParams({ atmoSaturationShift: v }),
      min: -0.5, max: 0.5, step: 0.01, precision: 2,
    });
    rangeRow(mapBody, "大气明度偏移", {
      get: () => mapParams().atmoBrightnessShift,
      set: (v) => mapLayerObj.setMapParams({ atmoBrightnessShift: v }),
      min: -0.5, max: 0.5, step: 0.01, precision: 2,
    });
    selectRow(mapBody, "空气透视雾", {
      get: () => (mapParams().fogEnabled ? 1 : 0),
      set: (v) => mapLayerObj.setMapParams({ fogEnabled: v === 1 }),
      options: [{ value: 1, label: "开" }, { value: 0, label: "关" }],
    });
    rangeRow(mapBody, "空气雾浓度", {
      get: () => mapParams().fogDensity,
      set: (v) => mapLayerObj.setMapParams({ fogDensity: v }),
      min: 0, max: 0.001, step: 0.00002, precision: 5,
    });

    addGroup("底图 · 影像着色");
    rangeRow(mapBody, "亮度", {
      get: () => mapParams().brightness,
      set: (v) => mapLayerObj.setMapParams({ brightness: v }),
      min: 0, max: 2, step: 0.01, precision: 2,
    });
    rangeRow(mapBody, "对比度", {
      get: () => mapParams().contrast,
      set: (v) => mapLayerObj.setMapParams({ contrast: v }),
      min: 0, max: 2, step: 0.01, precision: 2,
    });
    rangeRow(mapBody, "饱和度", {
      get: () => mapParams().saturation,
      set: (v) => mapLayerObj.setMapParams({ saturation: v }),
      min: 0, max: 2, step: 0.01, precision: 2,
    });
    rangeRow(mapBody, "伽马", {
      get: () => mapParams().gamma,
      set: (v) => mapLayerObj.setMapParams({ gamma: v }),
      min: 0.2, max: 3, step: 0.01, precision: 2,
    });
    rangeRow(mapBody, "色相偏移", {
      get: () => mapParams().hue,
      set: (v) => mapLayerObj.setMapParams({ hue: v }),
      min: 0, max: 360, step: 1, precision: 0, unit: "°",
    });
    rangeRow(mapBody, "不透明度", {
      get: () => mapParams().opacity,
      set: (v) => mapLayerObj.setMapParams({ opacity: v }),
      min: 0, max: 1, step: 0.01, precision: 2,
    });
    colorRow(mapBody, "无影像时的地球底色", {
      get: () => rgbOf(mapParams().baseColor || "#0a4b60"),
      set: (rgb) => mapLayerObj.setMapParams({ baseColor: hexOf(rgb) }),
    });

    const mapFoot = document.createElement("div");
    mapFoot.className = "card-foot";
    const mapResetBtn = document.createElement("button");
    mapResetBtn.type = "button";
    mapResetBtn.textContent = "恢复默认";
    mapResetBtn.addEventListener("click", () => {
      mapLayerObj.resetMapParams();
      refreshAll();
      showToast("已恢复默认");
    });
    mapFoot.append(mapResetBtn);
    mapBody.append(mapFoot);
  }

  // ---- 作业船卡：卡头复选框控制显隐，按钮飞往船舶视角 ----
  const vesselLayerId = assetLayerRuntimeId("vessel-dredger");
  if (handle.layers.entry(vesselLayerId)) {
    const vesselBody = makeCard("作业船", vesselLayerId);
    const hint = document.createElement("div");
    hint.className = "group";
    hint.textContent = "外海锚位作业船（含水下绞刀结构）";
    const foot = document.createElement("div");
    foot.className = "card-foot";
    const flyBtn = document.createElement("button");
    flyBtn.type = "button";
    flyBtn.textContent = "飞往作业船";
    flyBtn.addEventListener("click", () => {
      applyCoastalPreset("ship");
      flyToCamera(sceneContent.cameras.ship, { map: false });
    });
    foot.append(flyBtn);
    vesselBody.append(hint, foot);
  }

  // ---- 右下关键视角条：点击从当前视角 flyTo 过去 ----
  // 海岸场景预设联动：切入「海边·崇明岛」「海边·海南岛」时自动套用专属水色/浪高/水位与泥沙/海砂底质，
  // 切回其他常规视角时还原切入前的常规海洋参数（不改写用户本机已保存的默认覆盖档）。
  let activeCoastalPreset: string | null = null;
  let baselineWater: WaterTunables | null = null;
  let baselineUnderwater: UnderwaterColorDefaults | null = null;
  const applyCoastalPreset = (viewKey: string): void => {
    const preset = coastalScenePreset(viewKey);
    if (preset) {
      if (!activeCoastalPreset) {
        baselineWater = water.getWaterParams();
        baselineUnderwater = pickUnderwater(water.getUnderwaterParams());
      }
      activeCoastalPreset = preset.id;
      water.setWaterParams(preset.water);
      water.setUnderwaterParams(preset.underwater);
      water.setBedSediment(preset.sediment);
      refreshAll();
      return;
    }
    if (activeCoastalPreset) {
      if (baselineWater) water.setWaterParams(baselineWater);
      if (baselineUnderwater) water.setUnderwaterParams(baselineUnderwater);
      water.setBedSediment(0.5);
      activeCoastalPreset = null;
      baselineWater = null;
      baselineUnderwater = null;
      refreshAll();
    }
  };

  const VIEW_ORDER = ["mountain", "chongming", "hainan", "offshore", "sea", "ship", "waterline", "sub", "uwTerrain"] as const;
  // 夕阳西下机位＋联动时刻：白天时刻点夕阳只会看到蓝天，故同时把时刻拨到昏前；
  // 切回其他常规白天视角时，若当前停留在夕阳时刻则自动恢复默认正午 12:00。
  const SUNSET_HOUR = 18;
  const DEFAULT_HOUR = sceneContent.demo.hourLocal;
  const SUNSET_CAM = { destination: [134.196, 18.512, 8], heading: 286, pitch: 2, roll: 0 };
  const viewBar = document.createElement("div");
  viewBar.id = "views";
  for (const key of VIEW_ORDER) {
    const cam = sceneContent.cameras[key];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = sceneContent.viewNames[key] ?? key;
    btn.title = sceneContent.viewDescriptions[key] ?? btn.textContent;
    btn.style.whiteSpace = "nowrap";
    // 山区/崇明岛/海南岛/海上为真实山海区域，需开启卫星底图；示例海域低空视角关闭底图保持海面纯净。
    const showMap = key === "mountain" || key === "chongming" || key === "hainan" || key === "offshore";
    btn.addEventListener("click", () => {
      if (Math.abs(Number(hourInput.value) - SUNSET_HOUR) < 0.05) applyHour(DEFAULT_HOUR);
      applyCoastalPreset(key);
      flyToCamera(cam, { map: showMap, duration: showMap ? 1.4 : 1.2 });
    });
    viewBar.append(btn);
  }
  const sunsetBtn = document.createElement("button");
  sunsetBtn.type = "button";
  sunsetBtn.textContent = "夕阳";
  sunsetBtn.addEventListener("click", () => {
    applyCoastalPreset("sunset");
    flyToCamera(SUNSET_CAM, { map: false });
    applyHour(SUNSET_HOUR);
  });
  viewBar.append(sunsetBtn);
  (document.getElementById("bottombar") ?? document.body).append(viewBar);

  refreshAll();
}

/** 水下 11 键子集：覆盖档存全部水下与斯涅尔窗光学调参，与 UnderwaterColorDefaults 对齐。 */
function pickUnderwater(t: UnderwaterTunables): UnderwaterColorDefaults {
  return {
    abs: t.abs,
    murk: t.murk,
    exposure: t.exposure,
    shafts: t.shafts,
    caustics: t.caustics,
    snow: t.snow,
    tint: [...t.tint],
    eta: t.eta,
    surfaceRipple: t.surfaceRipple,
    skyGain: t.skyGain,
    tirContrast: t.tirContrast,
  };
}