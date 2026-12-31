import { describe, expect, it } from "vitest";
import { assembleLayers } from "./assemble";
import type { LayerFactory } from "../core/layer";
import type { RegisteredPlugin } from "./types";

function factory(id: string, extra: Partial<LayerFactory> = {}): LayerFactory {
  return { id, label: id, domain: "asset", defaultVisible: true, create: () => ({ setVisible() {} }), ...extra };
}

function registered(id: string, layers: LayerFactory[]): RegisteredPlugin {
  return {
    plugin: { id, version: "1.0.0", engineRange: "*", layers },
    layers,
    panels: [],
    commands: [],
    content: [],
  };
}

describe("assembleLayers", () => {
  it("orders plugin-provided services before the core layers that require them", () => {
    const core = [factory("atmosphere", { provides: ["sky.environment"] }), factory("water", { requires: ["sky.environment"], provides: ["hydrology.sea"] })];
    const pluginLayer = factory("sand-surface", { requires: ["hydrology.sea"], provides: ["terrain.fillSurface"] });
    const merged = assembleLayers(core, [registered("sand", [pluginLayer])]);
    expect(merged.map((f) => f.id)).toEqual(["atmosphere", "water", "sand-surface"]);
  });

  it("interleaves core and plugin layers to satisfy cross-package service dependencies", () => {
    const core = [factory("water", { requires: ["terrain.fillSurface"] }), factory("atmosphere", { provides: ["sky.environment"] })];
    const pluginLayer = factory("sand-surface", { requires: ["sky.environment"], provides: ["terrain.fillSurface"] });
    const merged = assembleLayers(core, [registered("sand", [pluginLayer])]);
    expect(merged.map((f) => f.id)).toEqual(["atmosphere", "sand-surface", "water"]);
  });

  it("throws when a required service has no provider", () => {
    const core = [factory("water", { requires: ["terrain.fillSurface"] })];
    expect(() => assembleLayers(core, [])).toThrow(/terrain\.fillSurface/);
  });
});
