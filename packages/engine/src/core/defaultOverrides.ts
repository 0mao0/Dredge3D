export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export class DefaultOverrideStore {
  private projectId: string;

  constructor(
    private readonly storage: StorageLike | null = browserStorage(),
    projectId = "default",
  ) {
    this.projectId = projectId;
  }

  /** 默认值按内容包隔离：宿主可用 setProject 切换命名空间。 */
  setProject(projectId: string): void {
    this.projectId = projectId;
  }

  key(panel: string): string {
    return `${this.projectId}.defaults.${panel}.v1`;
  }

  read<T>(panel: string, validate: (value: unknown) => T | null): T | null {
    try {
      if (!this.storage) return null;
      const raw = this.storage.getItem(this.key(panel));
      if (!raw) return null;
      const envelope = JSON.parse(raw) as { version?: unknown; value?: unknown };
      if (!envelope || typeof envelope !== "object" || envelope.version !== 1 || !("value" in envelope)) return null;
      return validate(envelope.value);
    } catch {
      return null;
    }
  }

  write<T>(panel: string, value: T): boolean {
    try {
      if (!this.storage) return false;
      this.storage.setItem(this.key(panel), JSON.stringify({ version: 1, value }));
      return true;
    } catch {
      return false;
    }
  }

  clear(panel: string): boolean {
    try {
      if (!this.storage) return false;
      this.storage.removeItem(this.key(panel));
      return true;
    } catch {
      return false;
    }
  }
}

export const panelDefaults = new DefaultOverrideStore();

export function numberField(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

export function booleanField(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function enumField<T extends string>(value: unknown, fallback: T, options: readonly T[]): T {
  return typeof value === "string" && options.includes(value as T) ? value as T : fallback;
}

export function colorField(value: unknown, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

export function recordField(value: unknown): Record<string, unknown> | null {
  return !!value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
