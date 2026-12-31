/** 垂直夸张的默认倍率（1 = 真实高程）；运行期唯一事实源在 LayerContext。 */
export const DEFAULT_HEIGHT_SCALE = 1;

/**
 * 将站点当地时刻转换为基准日 UTC ISO 字符串（库内一律 UTC，带 Z 后缀）。
 * 传入站点经度 lonDeg 时按当地真太阳时区（lonDeg / 15 小时）换算，避免站点东移/西移后太阳高度角失真；
 * 缺省时回退东八区（+8h）以兼容旧调用。
 */
export function siteClockIso(date: string, hourLocal: number, lonDeg?: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const minutes = Math.round(hourLocal * 60);
  const offsetHours = typeof lonDeg === "number" && Number.isFinite(lonDeg) ? lonDeg / 15 : 8;
  const utcMs = Date.UTC(year, month - 1, day) + Math.round((minutes - offsetHours * 60) * 60_000);
  return new Date(utcMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** 吹填近景（fill）与播放作业视角的纵向放大倍率；其余视角回落到默认 1×。 */
export const FILL_VIEW_SCALE = 15;

/** 图层 id ↔ 单字名（与图层栏按钮一致，视角详情展示「仅打开」组合用）。 */
export const VIEW_LAYER_CN: Record<string, string> = {
  atmosphere: "天",
  clouds: "云",
  water: "水",
  basemap: "底",
  shoreline: "线",
  mudline: "滩",
  pipelines: "管",
  fillGrids: "圃",
  vessels: "船",
  dikes: "堤",
  fillSurface: "砂",
  flow: "流",
  t1Sss: "浓",
  t1Sal: "盐",
  monitorStations: "站",
  habitatZones: "范",
};

/**
 * 沉积形态参数（2026-11-01 用户物理口径，替代旧圆锥堆）。
 * 吹填浓度低、三网格南侧半开口、受潮流作用——排砂不成圆锥，是**沿潮扩散羽**：
 * 顺潮带得远（长轴沿 D01）、横潮淤得快；扩散到堤坝的淤在堤侧，
 * 扩散出外侧开口的随潮流失（乘到开挖方量＝利用率）。
 */
export const FILL_DEPOSITION = {
  /** 砂膜最小厚度（米）：防与泥面共面闪烁，不计入方量 */
  film: 0.5,
  /** 顺潮扩散衰减长度（米）：潮流平行 D01，羽体顺堤拉成长带 */
  plumeAlongM: 850,
  /** 横潮扩散衰减长度（米）：横潮向仓内扩散明显短于顺潮 */
  plumeCrossM: 330,
  /** 扩散脊峰值（米）：低浓度摊淤后的砂面起伏，替代旧锥峰 4 m */
  plumePeak: 2.5,
  /** 堤侧淤积带宽度（米）：羽体触堤受阻，撞堤量淤在堤线旁 */
  dikeBandM: 70,
  /** 撞堤量折算进堤侧淤积带的比例（其余在潮往复中悬移外排） */
  dikeShare: 0.45,
  /** 东北开口外流带长度（米）：越过开口边进邻格的流失砂尾可见长度 */
  spillLenM: 900,
  /** 外流带厚度衰减长度（米）：出开口后随落速摊薄 */
  spillDecayM: 320,
  /** 外流带留存增益：远端残余占口门厚度的比例（随潮悬走、场后冲平） */
  spillGain: 0.3,
};
