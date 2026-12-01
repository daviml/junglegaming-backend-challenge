import { createHash } from "node:crypto";

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();

  const normalized: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    normalized[key] = canonicalizeValue(record[key]);
  }
  return normalized;
}

/**
 * Gera string JSON canônica com chaves ordenadas recursivamente e hash SHA-256 determinístico (§9).
 */
export function toCanonicalJson(payload: unknown): string {
  return JSON.stringify(canonicalizeValue(payload));
}

export function computePayloadHash(payload: unknown): string {
  const canonical = toCanonicalJson(payload);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `sha256:${digest}`;
}
