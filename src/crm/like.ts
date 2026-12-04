/**
 * A LIKE pattern that matches `query` anywhere, with the user's own `%`, `_` and `\` taken literally.
 * Use with `LIKE ? ESCAPE '\'`. SQLite's LIKE is case-insensitive for ASCII.
 */
export function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}
