/** 四课题面板内容契约：趋势、监测、塑滩、生境。 */

export interface DictOption {
  dictValue: string;
  dictLabel: string;
}

export interface DaySeries {
  times: string[];
  list1: number[];
  list2: number[];
  list3: number[];
  list4: number[];
  list5: number[];
  list6: number[];
  list7: number[];
}

export const ALARM_LEVEL_KEYS = ["红", "橙", "黄", "绿", "蓝"] as const;
export type AlarmLevelKey = (typeof ALARM_LEVEL_KEYS)[number];

export interface AlarmRow {
  id: number | string;
  typeText: string;
  /** 报警等级显示文案（可随内容包本地化）。 */
  levelText: string;
  /** 报警等级色标键（红/橙/黄/绿/蓝）；无等级时为 `--`。 */
  levelKey: AlarmLevelKey | "--";
  avgText: string;
  dateText: string;
  timeText: string;
}

export interface EcoPhoto {
  id: number | string;
  name: string;
  img: string;
}

export interface MonitorSnapshot {
  hydrology: DaySeries;
  waterQuality: DaySeries;
  levelCount: number[];
  alarmRows: AlarmRow[];
  alarmTotal: number;
  eco: EcoPhoto[];
}

export interface TrendCards {
  years: string[];
  erosion: number[];
  habitatYears: string[];
  habitat0m: number[];
  habitat2m: number[];
  habitat5m: number[];
  engineering: Array<{ label: string; value: string }>;
  mapTypes: Array<{ label: string; value: string }>;
  typeCells: Array<{ label: string; value: string; icon: string }>;
  timelines: Record<string, Array<{ label: string; value: string }>>;
  legends: Record<string, { title: string; unit: string; stops: Array<{ c: string; l: string }> }>;
  summaries: Record<string, string>;
}

export interface ShoalCards {
  tide: Array<{ h: number; t: number; c: number }>;
  years: Array<{ label: string; value: string; enabled: boolean }>;
  steps: string[];
  resource: Array<{ name: string; value: string; desc: string }>;
  twins: Array<{ id: string; name: string; desc: string[]; progress: number; years: string[] }>;
}

export interface MonitorCards {
  hydroIndices: Array<{ value: string; label: string; unit: string }>;
  waterIndices: Array<{ value: string; label: string }>;
  alarmLevelNames: string[];
  alarmTypeDict: DictOption[];
  alarmLevelDict: DictOption[];
  alarmIndexDict: DictOption[];
  sample: MonitorSnapshot;
}

export interface HabitatCards {
  species: Array<{ id: string; name: string }>;
  speciesInfo: Record<string, { depth: string; salinity: string; substrate: string; temp: string }>;
  factor: {
    categories: string[];
    series: Array<{ name: string; data: number[]; color: string }>;
  };
  transplant: {
    categories: string[];
    before: number[];
    after: number[];
  };
  benthic: {
    categories: string[];
    series: Array<{ name: string; data: number[]; color: string }>;
  };
}

export interface CardsContent {
  trend: TrendCards;
  shoal: ShoalCards;
  monitor: MonitorCards;
  habitat: HabitatCards;
}
