/** All timestamps are stored in UTC ISO-8601 (handoff §6). */
export function nowIso(): string {
  return new Date().toISOString();
}

export function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const ISO_OFFSET_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2}:\d{2})$/;

/** Preserve existing UTC Z timestamps verbatim (including sub-ms precision),
 * and normalize numeric-offset timestamps to UTC without losing fractional digits.
 */
export function normalizeUtcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.endsWith("Z")) return value;
  if (value.endsWith("z")) return `${value.slice(0, -1)}Z`;
  const match = value.match(ISO_OFFSET_RE);
  if (match) {
    const [, base, fraction, offset] = match;
    const utcWhole = isoOrNull(`${base}${offset}`);
    if (utcWhole) {
      if (!fraction) return utcWhole;
      const padded = fraction.length < 4 ? fraction.padEnd(4, "0") : fraction;
      return `${utcWhole.slice(0, 19)}${padded}Z`;
    }
  }
  return isoOrNull(value);
}

export function dateOnly(iso: string | null | undefined): string | null {
  if (!iso) return null;
  return iso.slice(0, 10);
}
