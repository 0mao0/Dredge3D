import { describe, expect, it } from "vitest";
import {
  assetLayerRuntimeId,
  createAssetLayerFactory,
  DEFAULT_VECTOR_STYLE,
  readVectorStyle,
  type AssetLayerRecord,
} from "./assets";
import type { LayerContext } from "../core/context";

const viewerStub = {} as LayerContext;

describe("asset layers", () => {
  it("namespaces runtime ids so project layers never clash with core layers", () => {
    expect(assetLayerRuntimeId("l_0123")).toBe("asset:l_0123");
  });

  it("merges stored vector style over defaults", () => {
    expect(readVectorStyle(undefined)).toEqual(DEFAULT_VECTOR_STYLE);
    const style = readVectorStyle({ strokeColor: "#ff0000", lineWidth: "3", fillOpacity: 0.5, clampToGround: false, bogus: 1 });
    expect(style.strokeColor).toBe("#ff0000");
    expect(style.lineWidth).toBe(3);
    expect(style.fillOpacity).toBe(0.5);
    expect(style.clampToGround).toBe(false);
    expect(style.fillColor).toBe(DEFAULT_VECTOR_STYLE.fillColor);
    expect(readVectorStyle({ lineWidth: "not-a-number" }).lineWidth).toBe(DEFAULT_VECTOR_STYLE.lineWidth);
  });

  it("describes each stored layer record as a factory", () => {
    const vector: AssetLayerRecord = { id: "l_1", type: "vector", name: "道路" };
    const factory = createAssetLayerFactory(vector);
    expect(factory.id).toBe("asset:l_1");
    expect(factory.label).toBe("道路");
    expect(factory.domain).toBe("asset");
    expect(factory.defaultVisible).toBe(true);

    const hidden = createAssetLayerFactory({ id: "l_2", type: "glb", visible: false });
    expect(hidden.label).toBe("l_2");
    expect(hidden.defaultVisible).toBe(false);
  });

  it("fails with readable errors when required sources are missing", async () => {
    await expect(createAssetLayerFactory({ id: "l_1", type: "vector" }).create(viewerStub)).rejects.toThrow(/featuresUrl/);
    await expect(createAssetLayerFactory({ id: "l_2", type: "glb" }).create(viewerStub)).rejects.toThrow(/source\.url/);
    await expect(createAssetLayerFactory({ id: "l_3", type: "tileset" }).create(viewerStub)).rejects.toThrow(/source\.url/);
    await expect(createAssetLayerFactory({ id: "l_4", type: "unknown" as never }).create(viewerStub)).rejects.toThrow(/不支持的资产图层类型/);
  });
});
