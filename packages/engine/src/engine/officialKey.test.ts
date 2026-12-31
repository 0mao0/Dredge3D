import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalPayloadJson } from "./license";
import { OFFICIAL_LICENSE_PUBLIC_KEY, evaluatePlugins } from "./plugins";
import type { DredgePlugin } from "./types";

describe("official offline license key", () => {
  it("is embedded as a 32-byte base64url Ed25519 public key", () => {
    expect(OFFICIAL_LICENSE_PUBLIC_KEY).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(OFFICIAL_LICENSE_PUBLIC_KEY, "base64url")).toHaveLength(32);
  });

  it("is used by default: a license signed by a different key is rejected", async () => {
    const foreign = generateKeyPairSync("ed25519");
    const payload = { licensee: "Foreign Signer", skus: ["plugin-sand"], issuedAt: new Date().toISOString() };
    const sig = sign(null, Buffer.from(canonicalPayloadJson(payload), "utf8"), foreign.privateKey).toString("base64url");
    const plugin = {
      id: "plugin-sand",
      version: "0.1.0",
      engineRange: "^0.1.0",
      layers: [{ id: "sand-layer", label: "sand", domain: "sand", defaultVisible: true, create: () => ({ setVisible() {} }) }],
      commercial: { sku: "plugin-sand", requiresLicense: true },
    } as unknown as DredgePlugin;

    const result = await evaluatePlugins({
      plugins: [plugin],
      engineVersion: "0.1.0",
      license: { v: 1, payload, sig },
    });

    expect(result.enabled).toHaveLength(0);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "PLUGIN_UNLICENSED", pluginId: "plugin-sand", message: "bad signature" }),
    ]);
  });
});
