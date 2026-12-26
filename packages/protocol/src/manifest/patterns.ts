// Part of the @graftweb/protocol/manifest entry: only validating and importing a package need it.

const PARAM = /^:([A-Za-z_][A-Za-z0-9_]*)([*+]?)$/;

/**
 * Bounds on path patterns (routes.exclude, routes.rewrites, headers): they become regular expressions, and wildcards
 * that can match the same characters backtrack polynomially on a path that does not match. With at most two
 * wildcards in a segment, three in all and two that cross segments ("**", ":name*", ":name+"), a match of a 1 KiB
 * path stays around a millisecond.
 */
export const PATTERN_LIMITS = { rules: 64, length: 256, perSegment: 2, total: 3, crossing: 2 } as const;

function overBudget(segments: Array<{ any: number; crossing: number }>): string | null {
  const L = PATTERN_LIMITS;
  let any = 0;
  let crossing = 0;
  for (const s of segments) {
    if (s.any > L.perSegment) return "more than " + L.perSegment + " wildcards in one segment";
    any += s.any;
    crossing += s.crossing;
  }
  if (crossing > L.crossing) return 'more than ' + L.crossing + ' wildcards that cross segments ("**", ":name*", ":name+")';
  if (any > L.total) return "more than " + L.total + " wildcards";
  return null;
}

/** Why a glob or rewrite source exceeds PATTERN_LIMITS, or null when it does not. */
export function patternProblem(source: string): string | null {
  if (source.length > PATTERN_LIMITS.length) return "longer than " + PATTERN_LIMITS.length + " characters";
  return overBudget(source.split("/").map((seg) => {
    const p = PARAM.exec(seg);
    if (p) return p[2] ? { any: 1, crossing: 1 } : { any: 0, crossing: 0 };
    let any = 0;
    let crossing = 0;
    // "**" is one wildcard that crosses segments, "*" one that does not; a longer run is both, in turn.
    for (const run of seg.match(/\*+/g) ?? []) {
      any += Math.ceil(run.length / 2);
      crossing += Math.floor(run.length / 2);
    }
    return { any, crossing };
  }));
}

/**
 * The same bounds on a compiled pattern (a regular expression source made by globToRegExpSource or
 * compileRewriteSource), for what reads compiled rules without the manifest they came from.
 */
export function compiledPatternProblem(source: string): string | null {
  if (source.length > PATTERN_LIMITS.length * 8) return "longer than " + PATTERN_LIMITS.length * 8 + " characters";
  const marked = source
    .replace(/\\./g, "L") // escaped literals
    // "**" as a whole segment keeps its own segment, as in patternProblem.
    .replace(/\(\?:\.\*\/\)\?/g, "X/")
    .replace(/\(\?:\/\.\*\)\?/g, "/X")
    .replace(/\[\^\/\][*+]?/g, (t) => (t.endsWith("*") ? "S" : "L"))
    .replace(/\.[*+]/g, "X");
  if (/[.*+{|]/.test(marked)) return "not a compiled path pattern";
  return overBudget(marked.split("/").map((seg) => ({ any: (seg.match(/[SX]/g) ?? []).length, crossing: (seg.match(/X/g) ?? []).length })));
}
