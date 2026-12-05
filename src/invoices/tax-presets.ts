import type { TaxPart } from "./totals";

// "Start from" in Settings › Invoices › Tax rates (mock: taxPresets). A preset only writes tax rates; the
// rates can be renamed, added to or removed afterwards like any other.

export interface PresetRate {
  name: string;
  /** Sum of the parts, or the single rate when `parts` is null. */
  rateBp: number;
  /** null: prints as "name rate%". Otherwise one printed line per part; [] prints no tax line. */
  parts: TaxPart[] | null;
}

export interface TaxPreset {
  label: string;
  /** In order; the first becomes the default rate for new lines. */
  rates: PresetRate[];
}

export const TAX_PRESETS = {
  uae: {
    label: "UAE VAT",
    rates: [
      { name: "VAT", rateBp: 500, parts: null },
      { name: "Zero-rated", rateBp: 0, parts: [{ name: "VAT", rateBp: 0 }] },
    ],
  },
  india: {
    label: "India GST",
    rates: [
      {
        name: "GST 18% (CGST + SGST)",
        rateBp: 1800,
        parts: [
          { name: "CGST", rateBp: 900 },
          { name: "SGST", rateBp: 900 },
        ],
      },
      { name: "IGST", rateBp: 1800, parts: null },
    ],
  },
  uk: {
    label: "UK VAT",
    rates: [
      { name: "VAT", rateBp: 2000, parts: null },
      { name: "VAT", rateBp: 0, parts: null },
    ],
  },
  none: { label: "No tax", rates: [{ name: "No tax", rateBp: 0, parts: [] }] },
} as const satisfies Record<string, TaxPreset>;

export type TaxPresetKey = keyof typeof TAX_PRESETS;
export const TAX_PRESET_KEYS = Object.keys(TAX_PRESETS) as [TaxPresetKey, ...TaxPresetKey[]];
/** Which preset was last applied, so the "Start from" select can show it. */
export const TAX_PRESET_SETTING_KEY = "tax_preset";
