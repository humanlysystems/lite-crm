import { describe, expect, it } from "vitest";
import { AVATAR_PALETTE } from "../web/src/lib/avatar";
import { SERIES_AVATAR } from "../web/src/screens/reports/charts/common";

/** WCAG relative luminance of a #RRGGBB colour. */
function luminance(hex: string): number {
  const channel = (offset: number) => {
    const c = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

const contrastWithWhite = (hex: string) => 1.05 / (luminance(hex) + 0.05);

describe("avatar colours", () => {
  // Initials are small white text, so each colour must meet the 4.5:1 bar for normal text (WCAG 1.4.3).
  it.each(AVATAR_PALETTE)("%s keeps white initials at 4.5:1 or better", (color) => {
    expect(contrastWithWhite(color)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(SERIES_AVATAR)("Reports › Team avatar fill %s does too", (color) => {
    expect(contrastWithWhite(color)).toBeGreaterThanOrEqual(4.5);
  });
});
