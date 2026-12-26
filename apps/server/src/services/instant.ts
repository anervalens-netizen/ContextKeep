import { z } from "zod";
import type { SearchTemporalDto } from "@contextkeep/shared";

/**
 * Order ISO instants without rounding fractional seconds to milliseconds. UTC
 * and numeric offsets (including minute-only times) share a UTC seconds key;
 * the arbitrary-precision fraction is compared separately by lexical order.
 * This never rewrites stored values. Legacy non-ISO values retain their former
 * lexical ordering; input validation remains the responsibility of the caller.
 */
export function instantKey(value: string): string {
  const match =
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(
      value,
    );
  if (!match) return value;
  let seconds = `${match[1]}:${match[2] ?? "00"}`;
  if (match[4] !== "Z") {
    // Parse only the whole-second component, never the fractional precision.
    const ms = Date.parse(seconds + match[4]);
    if (!Number.isFinite(ms)) return value;
    seconds = new Date(ms).toISOString().slice(0, -5);
  }
  return `${seconds}.${(match[3] ?? "").replace(/0+$/, "")}`;
}

export function compareInstants(a: string, b: string): number {
  const left = instantKey(a);
  const right = instantKey(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

const verifiedObservationInstant = z.iso.datetime({ offset: true });

// Legacy capture timestamps may omit zero seconds. Keep observation
// validation separate and never rewrite the persisted representation.
export function validWriteTime(value: string) {
  return verifiedObservationInstant.safeParse(
    value.replace(/(T\d{2}:\d{2})(?=Z$|[+-]\d{2}:?\d{2}$)/, "$1:00"),
  ).success;
}

/** SQLite date functions round fractional seconds. Compare UTC keys instead,
 * including legacy numeric offsets. Invalid stored times cannot prove inclusion. */
export function writtenThrough(recorded: unknown, created: unknown, updated: unknown, cutoff: unknown): number {
  const within = (value: unknown) => typeof value === "string" &&
    validWriteTime(value) && typeof cutoff === "string" &&
    instantKey(value) <= cutoff;
  return Number(within(recorded) && (created === recorded || within(created)) &&
    (updated === created || updated === recorded || within(updated)));
}

type ObservationTimes = {
  sourceEventAt: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
};

/** An exact legacy empty string means missing time, never a dated observation. */
export function optionalObservationInstant(time: string | null): string | null {
  return time === "" ? null : time;
}

export function observationWindow({
  sourceEventAt,
  effectiveFrom,
  effectiveTo,
}: ObservationTimes): { starts: string | null; ends: string | null } | null {
  // Legacy DTOs may contain empty strings for missing structured time.
  // An absent event/effective date is capture-only evidence, not a fabricated
  // current event. Keep genuinely malformed nonempty dates invalid.
  sourceEventAt = optionalObservationInstant(sourceEventAt);
  effectiveFrom = optionalObservationInstant(effectiveFrom);
  effectiveTo = optionalObservationInstant(effectiveTo);
  const times = [sourceEventAt, effectiveFrom, effectiveTo];
  if (
    times.some((time) => time !== null && !verifiedObservationInstant.safeParse(time).success) ||
    (effectiveFrom !== null &&
      effectiveTo !== null &&
      compareInstants(effectiveFrom, effectiveTo) >= 0)
  ) return null;

  const event = sourceEventAt === null ? null : instantKey(sourceEventAt);
  const effective = effectiveFrom === null ? null : instantKey(effectiveFrom);
  return {
    starts: event !== null && effective !== null
      ? (event > effective ? event : effective)
      : event ?? effective,
    ends: effectiveTo === null ? null : instantKey(effectiveTo),
  };
}

export function observationEligibility(
  times: ObservationTimes,
  nowIso: string,
): SearchTemporalDto["eligibility"] {
  const window = observationWindow(times);
  if (!window) return "invalid";
  const now = instantKey(nowIso);
  if (window.starts !== null && window.starts > now) return "future";
  if (window.ends !== null && window.ends <= now) return "expired";
  return window.starts === null ? "unknown" : "dated";
}
