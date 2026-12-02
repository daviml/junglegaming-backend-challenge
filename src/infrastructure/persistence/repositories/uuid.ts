const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normaliza para minúsculas; devolve `null` quando o valor não é UUID (evita erro de cast no PG). */
export function normalizeUuidOrNull(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}
