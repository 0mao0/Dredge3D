import { describe, expect, it } from "vitest";
import { createMemoryRepository } from "./repository";
import type { SceneContent } from "../core/scene";
import type { DikeSpec, TideTableSpec } from "../core/repo";

const scene = {
  site: { name: "Memory Demo" },
  demo: { date: "2026-04-20", hourLocal: 10 },
} as unknown as SceneContent;

describe("createMemoryRepository", () => {
  it("exposes the given scene, dikes and tide table", () => {
    const dikes: DikeSpec[] = [];
    const tide = { projectId: "p", epochMs: 0, datumOffsetM: 1, cycleHours: 12.42, z0Cm: 0, constituents: [], residualsCm: [] } as TideTableSpec;
    const repo = createMemoryRepository({ scene, dikes, tideTable: tide });
    expect(repo.kind).toBe("json");
    expect(repo.scene()).toBe(scene);
    expect(repo.dikes()).toBe(dikes);
    expect(repo.tideTable()).toBe(tide);
    expect(repo.project.projectId).toBe("inline");
    expect(repo.project.documentTitle).toBe("Memory Demo");
  });

  it("fills safe defaults for missing dikes, tide table and project", () => {
    const repo = createMemoryRepository({ scene, project: { projectId: "custom", schemaVersion: 1, contentVersion: "1.0.0", documentTitle: "D", bannerTitle: "B" } });
    expect(repo.project.projectId).toBe("custom");
    expect(repo.dikes()).toEqual([]);
    const tide = repo.tideTable();
    expect(tide.projectId).toBe("custom");
    expect(tide.constituents).toEqual([]);
    expect(tide.residualsCm).toEqual([]);
    expect(Number.isFinite(tide.epochMs)).toBe(true);
  });
});
