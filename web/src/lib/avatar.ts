import type { CSSProperties } from "react";

// The mock gives each person their own avatar colour (blue, purple, green, then orange). A stable hash of the
// person's id picks from that palette, so a person keeps one colour everywhere. Every colour keeps the white
// initials at 4.5:1 or better (mock avatar-contrast): blue is the app's accent, and the green, orange, pink and teal
// are the mock's hues darkened just past that line.
export const AVATAR_PALETTE = ["#096BE2", "#7A5AF8", "#0D864E", "#AB6406", "#DA2A73", "#09817D", "#6B7385"] as const;

export function avatarColor(personId: string): string {
  let hash = 0;
  for (let i = 0; i < personId.length; i++) hash = (hash * 31 + personId.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]!;
}

/** Inline style for `.avatar`, which reads its colour from --bgc. */
export const avatarStyle = (personId: string): CSSProperties => ({ "--bgc": avatarColor(personId) }) as CSSProperties;
