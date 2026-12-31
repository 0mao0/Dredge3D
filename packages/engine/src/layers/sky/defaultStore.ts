import { booleanField, numberField, panelDefaults, recordField } from "../../core/defaultOverrides";
import { SKY_CONTROLS } from "../../config/skyControls";
import { DEFAULT_ATMOSPHERE, type AtmosphereParams } from "./atmosphere";
import { DEFAULT_CLOUDS, type CloudParams } from "./clouds";

export interface SkyDefaultValue {
  clouds: Record<string, number | undefined>;
  atmosphere: Record<string, number>;
  cloudQualityCustom: boolean;
  atmoQualityCustom: boolean;
}

export function validateSkyDefaults(raw: unknown): SkyDefaultValue | null {
  const root = recordField(raw);
  if (!root) return null;
  const cloudInput = recordField(root.clouds);
  const atmosphereInput = recordField(root.atmosphere);
  if (!cloudInput || !atmosphereInput) return null;
  const clouds: Record<string, number | undefined> = { ...DEFAULT_CLOUDS, dbg: 0 };
  const atmosphere: Record<string, number> = { ...DEFAULT_ATMOSPHERE } as unknown as Record<string, number>;

  for (const control of SKY_CONTROLS) {
    const input = control.scope === "clouds" ? cloudInput : atmosphereInput;
    const target = control.scope === "clouds" ? clouds : atmosphere;
    const fallback = Number(target[control.key]);
    const rawValue = input[control.key];
    if (control.kind === "range") {
      target[control.key] = numberField(rawValue, fallback, control.min, control.max);
    } else {
      target[control.key] = control.options.some((option) => option.value === rawValue) ? Number(rawValue) : fallback;
    }
  }
  return {
    clouds,
    atmosphere,
    cloudQualityCustom: booleanField(root.cloudQualityCustom, false),
    // 旧档没有此字段时按未锁定处理，画质档照常接管
    atmoQualityCustom: booleanField(root.atmoQualityCustom, false),
  };
}

export function readSkyDefaults(): SkyDefaultValue | null {
  return panelDefaults.read("sky", validateSkyDefaults);
}

export function writeSkyDefaults(
  clouds: CloudParams,
  atmosphere: AtmosphereParams,
  cloudQualityCustom: boolean,
  atmoQualityCustom: boolean,
): boolean {
  const cloudValues: Record<string, number | undefined> = {};
  const atmosphereValues: Record<string, number> = {};
  for (const control of SKY_CONTROLS) {
    if (control.scope === "clouds") {
      cloudValues[control.key] = control.key === "dbg"
        ? clouds.dbg ?? 0
        : Number((clouds as unknown as Record<string, number>)[control.key]);
    } else {
      atmosphereValues[control.key] = Number((atmosphere as unknown as Record<string, number>)[control.key]);
    }
  }
  return panelDefaults.write("sky", {
    clouds: cloudValues,
    atmosphere: atmosphereValues,
    cloudQualityCustom,
    atmoQualityCustom,
  } satisfies SkyDefaultValue);
}

export function clearSkyDefaults(): boolean {
  return panelDefaults.clear("sky");
}
