import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { evaluatePlugins, satisfiesRange } from "./plugins";
import { canonicalPayloadJson, encodePublicKey, type LicensePayload } from "./license";
import type { LayerFactory } from "../core/layer";
import type { DredgePlugin } from "./types";

let privateKey: KeyObject;
let publicKey: string;

function signLicense(payload: LicensePayload) {
  const sig = sign(null, Buffer.from(canonicalPayloadJson(payload), "utf8"), privateKey).toString("base64url");
  return { v: 1 as const, payload, sig };
}

function makePlugin(id: string, extra: Partial<DredgePlugin> = {}): DredgePlugin {
  const layer = { id: `${id}-layer`, label: `${id} layer`, domain: "asset", defaultVisible: true, create: () => ({ setVisible() {} }) } as LayerFactory;
  return { id, version: "1.0.0", engineRange: "^0.1.0", layers: [layer], ...extra };
}

beforeAll(() => {
  const keys = generateKeyPairSync("ed25519");
  privateKey = keys.privateKey;
  const der = keys.publicKey.export({ format: "der", type: "spki" });
  publicKey = encodePublicKey(new Uint8Array(der).slice(-32));
});

describe("satisfiesRange", () => {
  it("supports exact, caret, tilde and comparator ranges", () => {
    expect(satisfiesRange("0.1.0", "^0.1.0")).toBe(true);
    expect(satisfiesRange("0.2.0", "^0.1.0")).toBe(false);
    expect(satisfiesRange("1.4.2", "^1.2.0")).toBe(true);
    expect(satisfiesRange("2.0.0", "^1.2.0")).toBe(false);
    expect(satisfiesRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesRange("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfiesRange("1.5.0", ">=1.0.0 <2.0.0")).toBe(true);
    expect(satisfiesRange("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
    expect(satisfiesRange("0.1.0", "*")).toBe(true);
    expect(satisfiesRange("0.1.0", "not-a-range")).toBe(false);
  });
});

describe("evaluatePlugins", () => {
  it("rejects a commercial plugin without a license", async () => {
    const plugin = makePlugin("commercial-x", { commercial: { sku: "plugin-x", requiresLicense: true } });
    const { enabled, diagnostics } = await evaluatePlugins({ plugins: [plugin], engineVersion: "0.1.0", licensePublicKey: publicKey });
    expect(enabled).toHaveLength(0);
    expect(diagnostics.map((d) => d.code)).toContain("PLUGIN_UNLICENSED");
    expect(diagnostics[0].pluginId).toBe("commercial-x");
  });

  it("enables a commercial plugin when the license is valid and covers its sku", async () => {
    const plugin = makePlugin("commercial-x", { commercial: { sku: "plugin-x", requiresLicense: true } });
    const license = signLicense({ licensee: "ACME", skus: ["plugin-x"], issuedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2030-01-01" });
    const { enabled, diagnostics } = await evaluatePlugins({ plugins: [plugin], engineVersion: "0.1.0", license, licensePublicKey: publicKey, now: new Date("2026-12-19T00:00:00Z") });
    expect(enabled.map((p) => p.plugin.id)).toEqual(["commercial-x"]);
    expect(diagnostics).toHaveLength(0);
  });

  it("rejects a commercial plugin when the license does not cover its sku or has expired", async () => {
    const plugin = makePlugin("commercial-x", { commercial: { sku: "plugin-x", requiresLicense: true } });
    const otherSku = signLicense({ licensee: "ACME", skus: ["plugin-y"], issuedAt: "2026-01-01T00:00:00.000Z" });
    const wrongSku = await evaluatePlugins({ plugins: [plugin], engineVersion: "0.1.0", license: otherSku, licensePublicKey: publicKey, now: new Date("2026-12-19T00:00:00Z") });
    expect(wrongSku.enabled).toHaveLength(0);
    expect(wrongSku.diagnostics[0]?.code).toBe("PLUGIN_UNLICENSED");

    const expired = signLicense({ licensee: "ACME", skus: ["plugin-x"], issuedAt: "2020-01-01T00:00:00.000Z", expiresAt: "2021-01-01" });
    const res = await evaluatePlugins({ plugins: [plugin], engineVersion: "0.1.0", license: expired, licensePublicKey: publicKey, now: new Date("2026-12-19T00:00:00Z") });
    expect(res.enabled).toHaveLength(0);
    expect(res.diagnostics[0]?.code).toBe("PLUGIN_UNLICENSED");
  });

  it("enables free plugins without any license", async () => {
    const { enabled, diagnostics } = await evaluatePlugins({ plugins: [makePlugin("free")], engineVersion: "0.1.0", licensePublicKey: publicKey });
    expect(enabled.map((p) => p.plugin.id)).toEqual(["free"]);
    expect(diagnostics).toHaveLength(0);
  });

  it("rejects plugins whose engineRange does not match the engine version", async () => {
    const plugin = makePlugin("future", { engineRange: "^2.0.0" });
    const res = await evaluatePlugins({ plugins: [plugin], engineVersion: "0.1.0", licensePublicKey: publicKey });
    expect(res.enabled).toHaveLength(0);
    expect(res.diagnostics[0]?.code).toBe("PLUGIN_INCOMPATIBLE_ENGINE");
  });

  it("marks structurally invalid plugins and duplicate ids as PLUGIN_INVALID", async () => {
    const bad = { id: "", version: "1.0.0", engineRange: "*" } as DredgePlugin;
    const badLayer = { ...makePlugin("bad-layer"), layers: [{ id: "x" } as unknown as LayerFactory] };
    const { enabled, diagnostics } = await evaluatePlugins({ plugins: [bad, badLayer], engineVersion: "0.1.0", licensePublicKey: publicKey });
    expect(enabled).toHaveLength(0);
    expect(diagnostics.filter((d) => d.code === "PLUGIN_INVALID").length).toBe(2);

    const dup = await evaluatePlugins({ plugins: [makePlugin("same"), makePlugin("same")], engineVersion: "0.1.0", licensePublicKey: publicKey });
    expect(dup.enabled.map((p) => p.plugin.id)).toEqual(["same"]);
    expect(dup.diagnostics.some((d) => d.code === "PLUGIN_INVALID" && d.pluginId === "same")).toBe(true);
  });

  it("keeps valid plugins enabled when another plugin is rejected", async () => {
    const licensed = makePlugin("paid", { commercial: { sku: "plugin-x", requiresLicense: true } });
    const broken = makePlugin("broken", { engineRange: "^9.0.0" });
    const license = signLicense({ licensee: "ACME", skus: ["plugin-x"], issuedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2030-01-01" });
    const res = await evaluatePlugins({ plugins: [broken, licensed, makePlugin("free")], engineVersion: "0.1.0", license, licensePublicKey: publicKey, now: new Date("2026-12-19T00:00:00Z") });
    expect(res.enabled.map((p) => p.plugin.id)).toEqual(["paid", "free"]);
    expect(res.diagnostics).toHaveLength(1);
  });
});
