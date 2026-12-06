import type { CSSProperties } from "react";

// The mock gives each person their own avatar colour (Sriram #2F86FF, Aisha #7A5AF8, Marco #12B76A, then
// #F79009). A stable hash of the person's id picks from that palette, so a person keeps one colour everywhere.
const AVATAR_PALETTE = ["#2F86FF", "#7A5AF8", "#12B76A", "#F79009", "#E04F8B", "#0BA5A0", "#6B7385"] as const;

export function avatarColor(personId: string): string {
  let hash = 0;
  for (let i = 0; i < personId.length; i++) hash = (hash * 31 + personId.charCodeAt(i)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]!;
}

/** Inline style for `.avatar`, which reads its colour from --bgc. */
export const avatarStyle = (personId: string): CSSProperties => ({ "--bgc": avatarColor(personId) }) as CSSProperties;
