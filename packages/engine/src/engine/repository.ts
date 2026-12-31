import type { DikeSpec, EngineRepository, ProjectManifest, TideTableSpec } from "../core/repo";
import type { SceneContent } from "../core/scene";
import { siteClockIso } from "../config";

export interface MemoryRepositoryInput {
  scene: SceneContent;
  dikes?: readonly DikeSpec[];
  tideTable?: TideTableSpec;
  project?: ProjectManifest;
}

/** Build an in-memory read-only repository — useful for embedding Dredge3D without a server. */
export function createMemoryRepository(input: MemoryRepositoryInput): EngineRepository {
  const scene = input.scene;
  const project: ProjectManifest = input.project ?? {
    projectId: "inline",
    schemaVersion: 1,
    contentVersion: "0.1.0",
    documentTitle: scene.site.name,
    bannerTitle: scene.site.name,
  };
  const tideTable: TideTableSpec = input.tideTable ?? {
    projectId: project.projectId,
    epochMs: Date.parse(siteClockIso(scene.demo.date, 0)),
    datumOffsetM: 0,
    cycleHours: 12.4206,
    z0Cm: 0,
    constituents: [],
    residualsCm: [],
  };
  const dikes: readonly DikeSpec[] = input.dikes ?? [];
  return {
    project,
    kind: "json",
    scene: () => scene,
    dikes: () => dikes,
    tideTable: () => tideTable,
  };
}
