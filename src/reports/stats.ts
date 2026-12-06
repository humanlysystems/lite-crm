export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Change from `before` to `now` as a fraction, or null when there is nothing to compare with. */
export const change = (now: number, before: number | null): number | null => (before ? (now - before) / before : null);

export const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);

/**
 * The biggest groups by count, then everything else folded into one "Other" group, so a chart never needs a fifth
 * series color. Folds only when it saves at least two groups: "Other" standing in for a single group would hide
 * its name for nothing.
 */
export function topWithOther<T extends { count: number }>(groups: T[], keep: number, other: (rest: T[]) => T): T[] {
  const sorted = [...groups].sort((a, b) => b.count - a.count);
  return sorted.length <= keep + 1 ? sorted : [...sorted.slice(0, keep), other(sorted.slice(keep))];
}
