/**
 * Dredge3D offline license verification.
 *
 * A license file is JSON:
 *   { v: 1, payload: { licensee, skus, issuedAt, expiresAt?, features? }, sig }
 * where `sig` is the base64url Ed25519 signature (EdDSA over the canonical
 * payload JSON: deep-sorted keys, no whitespace). The public key is shipped
 * inside the engine; the private key never leaves the vendor's issuer tool.
 */
import * as ed from "@noble/ed25519";

export interface LicensePayload {
  licensee: string;
  skus: string[];
  issuedAt: string;
  expiresAt?: string;
  features?: string[];
}

export interface LicenseFile {
  v: 1;
  payload: LicensePayload;
  sig: string;
}

export type LicenseVerification =
  | { valid: true; payload: LicensePayload }
  | { valid: false; reason: string };

const textEncoder = new TextEncoder();

function invalid(reason: string): LicenseVerification {
  return { valid: false, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

/** Canonical JSON of a license payload: keys sorted (deeply), no whitespace, array order preserved. */
export function canonicalPayloadJson(payload: LicensePayload): string {
  return JSON.stringify(sortDeep(payload));
}

function isValidPayload(value: unknown): value is LicensePayload {
  if (!isRecord(value)) return false;
  if (typeof value.licensee !== "string" || value.licensee.length === 0) return false;
  if (typeof value.issuedAt !== "string" || Number.isNaN(Date.parse(value.issuedAt))) return false;
  if (!Array.isArray(value.skus) || value.skus.length === 0) return false;
  if (!value.skus.every((sku) => typeof sku === "string" && sku.length > 0)) return false;
  if (value.expiresAt !== undefined && typeof value.expiresAt !== "string") return false;
  if (value.features !== undefined) {
    if (!Array.isArray(value.features)) return false;
    if (!value.features.every((feature) => typeof feature === "string")) return false;
  }
  return true;
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error("invalid base64url");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Encode a raw 32-byte Ed25519 public key as base64url (the format embedded in the engine). */
export function encodePublicKey(raw: Uint8Array): string {
  return encodeBase64Url(raw);
}

function decodePublicKey(publicKey: string): Uint8Array {
  const bytes = /^[0-9a-fA-F]{64}$/.test(publicKey)
    ? Uint8Array.from(publicKey.match(/../g)!.map((hex) => parseInt(hex, 16)))
    : decodeBase64Url(publicKey);
  if (bytes.length !== 32) throw new Error("public key must be 32 bytes");
  return bytes;
}

/**
 * Verify the signature, structure and expiry of an offline license.
 * `expiresAt` may be a date-only string (valid through 23:59:59.999 UTC of that
 * day) or a full ISO timestamp (valid up to that instant). Missing expiry means perpetual.
 */
export async function verifyLicense(
  license: unknown,
  publicKey: string,
  now: Date = new Date(),
): Promise<LicenseVerification> {
  if (!isRecord(license)) return invalid("license must be an object");
  if (license.v !== 1) return invalid("unsupported license version");
  if (typeof license.sig !== "string" || license.sig.length === 0) return invalid("missing signature");
  if (!isValidPayload(license.payload)) return invalid("invalid license payload");

  let publicKeyBytes: Uint8Array;
  try {
    publicKeyBytes = decodePublicKey(publicKey);
  } catch {
    return invalid("invalid public key");
  }

  let signature: Uint8Array;
  try {
    signature = decodeBase64Url(license.sig);
  } catch {
    return invalid("invalid signature encoding");
  }

  let signatureOk = false;
  try {
    const message = textEncoder.encode(canonicalPayloadJson(license.payload));
    signatureOk = await ed.verifyAsync(signature, message, publicKeyBytes);
  } catch {
    return invalid("signature verification error");
  }
  if (!signatureOk) return invalid("bad signature");

  const expiresAt = license.payload.expiresAt;
  if (expiresAt !== undefined) {
    let expiryMs: number;
    if (/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) {
      expiryMs = Date.parse(`${expiresAt}T23:59:59.999Z`);
    } else {
      expiryMs = Date.parse(expiresAt);
    }
    if (Number.isNaN(expiryMs)) return invalid("invalid expiry date");
    if (now.getTime() > expiryMs) return invalid("license expired");
  }

  return { valid: true, payload: license.payload };
}
