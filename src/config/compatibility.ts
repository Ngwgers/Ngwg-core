import { CORE_VERSION } from "../version.ts";

export interface NgwgCompatibilityResult {
  /** A usable engines.ngwg declaration was provided. */
  declared: boolean;
  /** The range is valid and includes the requested Core version. */
  compatible: boolean;
  range?: string;
  error?: string;
}

type Version = [number, number, number];

function parseVersion(value: string): Version | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (!match) return null;
  const version = match.slice(1).map(Number) as Version;
  return version.every(Number.isSafeInteger) ? version : null;
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function satisfies(range: string, current: Version): boolean | null {
  const alternatives = range.split("||").map((part) => part.trim());
  if (alternatives.some((part) => !part)) return null;

  for (const alternative of alternatives) {
    if (alternative === "*") return true;
    const shorthand = /^([~^])(\d+\.\d+\.\d+)$/.exec(alternative);
    if (shorthand) {
      const lower = parseVersion(shorthand[2]);
      if (!lower) return null;
      let upper: Version;
      if (shorthand[1] === "~") upper = [lower[0], lower[1] + 1, 0];
      else if (lower[0] > 0) upper = [lower[0] + 1, 0, 0];
      else if (lower[1] > 0) upper = [0, lower[1] + 1, 0];
      else upper = [0, 0, lower[2] + 1];
      if (compare(current, lower) >= 0 && compare(current, upper) < 0) return true;
      continue;
    }

    const tokens = alternative.split(/[\s,]+/).filter(Boolean);
    if (tokens.length === 0) return null;
    let matches = true;
    for (const token of tokens) {
      const part = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(token);
      if (!part) return null;
      const target = parseVersion(part[2]);
      if (!target) return null;
      const order = compare(current, target);
      switch (part[1] ?? "=") {
        case ">=": matches &&= order >= 0; break;
        case "<=": matches &&= order <= 0; break;
        case ">": matches &&= order > 0; break;
        case "<": matches &&= order < 0; break;
        default: matches &&= order === 0;
      }
    }
    if (matches) return true;
  }
  return false;
}

/**
 * Check a component manifest's `engines` value against an Ngwg Core version.
 * Supported ranges are `*`, exact X.Y.Z, `^X.Y.Z`, `~X.Y.Z`, comparator
 * conjunctions (`>=X.Y.Z <M.m.p`), and `||` alternatives. Missing `ngwg` is
 * reported separately so callers can warn during the compatibility transition.
 */
export function checkNgwgCompatibility(
  engines: unknown,
  currentVersion = CORE_VERSION,
): NgwgCompatibilityResult {
  const current = parseVersion(currentVersion);
  if (!current) return { declared: true, compatible: false, error: `invalid Core version "${currentVersion}"` };
  if (engines === undefined) return { declared: false, compatible: true };
  if (engines === null || typeof engines !== "object" || Array.isArray(engines)) {
    return { declared: true, compatible: false, error: '"engines" must be a map with an "ngwg" range' };
  }
  const rangeValue = (engines as Record<string, unknown>).ngwg;
  if (rangeValue === undefined) return { declared: false, compatible: true };
  if (typeof rangeValue !== "string" || !rangeValue.trim()) {
    return { declared: true, compatible: false, error: '"engines.ngwg" must be a non-empty version range' };
  }
  const range = rangeValue.trim();
  const compatible = satisfies(range, current);
  if (compatible === null) {
    return {
      declared: true,
      compatible: false,
      range,
      error: `unsupported Ngwg version range "${range}"; use *, X.Y.Z, ^X.Y.Z, ~X.Y.Z, comparator ranges, or || alternatives`,
    };
  }
  return { declared: true, compatible, range };
}
