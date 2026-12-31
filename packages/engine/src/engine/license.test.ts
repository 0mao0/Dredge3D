import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  canonicalPayloadJson,
  encodePublicKey,
  verifyLicense,
  type LicensePayload,
} from "./license";

interface KeyPair {
  privateKey: KeyObject;
  publicKey: string;
}

function makeKeys(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const raw = new Uint8Array(der).slice(-32);
  return { privateKey, publicKey: encodePublicKey(raw) };
}

function signLicense(payload: LicensePayload, privateKey: KeyObject, publicKey: string) {
  const message = Buffer.from(canonicalPayloadJson(payload), "utf8");
  const sig = sign(null, message, privateKey).toString("base64url");
  return { v: 1 as const, payload, sig };
}

const basePayload: LicensePayload = {
  licensee: "测试客户",
  skus: ["plugin-sand"],
  issuedAt: "2026-12-19T00:00:00.000Z",
  expiresAt: "2027-12-31",
};

describe("canonicalPayloadJson", () => {
  it("sorts keys deterministically regardless of insertion order", () => {
    const a = canonicalPayloadJson({ skus: ["b", "a"], licensee: "x", issuedAt: "t" } as LicensePayload);
    const b = canonicalPayloadJson({ issuedAt: "t", licensee: "x", skus: ["b", "a"] });
    expect(a).toBe(b);
    expect(a).toBe('{"issuedAt":"t","licensee":"x","skus":["b","a"]}');
  });
});

describe("verifyLicense", () => {
  let keys: KeyPair;
  beforeAll(() => {
    keys = makeKeys();
  });

  it("accepts a correctly signed license", async () => {
    const lic = signLicense(basePayload, keys.privateKey, keys.publicKey);
    const res = await verifyLicense(lic, keys.publicKey, new Date("2026-12-19T12:00:00Z"));
    expect(res.valid).toBe(true);
    if (res.valid) expect(res.payload.skus).toEqual(["plugin-sand"]);
  });

  it("rejects a tampered payload", async () => {
    const lic = signLicense(basePayload, keys.privateKey, keys.publicKey);
    const tampered = { ...lic, payload: { ...lic.payload, skus: ["plugin-sand", "plugin-other"] } };
    const res = await verifyLicense(tampered, keys.publicKey, new Date("2026-12-19T12:00:00Z"));
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.reason).toMatch(/signature/i);
  });

  it("rejects a license signed by another key", async () => {
    const other = makeKeys();
    const lic = signLicense(basePayload, other.privateKey, other.publicKey);
    const res = await verifyLicense(lic, keys.publicKey, new Date("2026-12-19T12:00:00Z"));
    expect(res.valid).toBe(false);
  });

  it("rejects a malformed license object", async () => {
    for (const bad of [null, "x", 42, {}, { v: 2, payload: basePayload, sig: "abc" }, { v: 1, payload: {}, sig: "abc" }]) {
      const res = await verifyLicense(bad, keys.publicKey);
      expect(res.valid).toBe(false);
    }
  });

  it("treats date-only expiresAt as valid through the end of that UTC day", async () => {
    const lic = signLicense(basePayload, keys.privateKey, keys.publicKey);
    const lastMs = await verifyLicense(lic, keys.publicKey, new Date("2027-12-31T23:59:59.999Z"));
    expect(lastMs.valid).toBe(true);
    const after = await verifyLicense(lic, keys.publicKey, new Date("2028-01-01T00:00:00.000Z"));
    expect(after.valid).toBe(false);
    if (!after.valid) expect(after.reason).toMatch(/expired/i);
  });

  it("treats a perpetual license (no expiresAt) as valid", async () => {
    const payload: LicensePayload = { licensee: "perpetual", skus: ["plugin-sand"], issuedAt: "2026-12-19T00:00:00.000Z" };
    const lic = signLicense(payload, keys.privateKey, keys.publicKey);
    const res = await verifyLicense(lic, keys.publicKey, new Date("2099-01-01T00:00:00Z"));
    expect(res.valid).toBe(true);
  });

  it("rejects an invalid public key or signature encoding without throwing", async () => {
    const lic = signLicense(basePayload, keys.privateKey, keys.publicKey);
    await expect(verifyLicense(lic, "not-a-key")).resolves.toMatchObject({ valid: false });
    await expect(verifyLicense({ ...lic, sig: "!!!" }, keys.publicKey)).resolves.toMatchObject({ valid: false });
  });
});
