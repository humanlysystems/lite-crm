import { z } from "zod";

/** Which blocks an invoice template shows, its accent colour and footer (design §7). */
export const TemplateOptionsSchema = z.object({
  showTaxIds: z.boolean(),
  showPaymentMethods: z.boolean(),
  showNotes: z.boolean(),
  // Plan 9b: approver line and seal are drawn once approvals and the seal exist.
  showApprover: z.boolean(),
  showSeal: z.boolean(),
  /** Square icon instead of the full logo in the header. */
  useIcon: z.boolean(),
  /** Only a hex colour: it is written into a style attribute, so nothing else may get through. */
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  footer: z.string().trim().max(500),
});

export type TemplateOptions = z.infer<typeof TemplateOptionsSchema>;
/**
 * Every paper layout, in the order the approved mock lists them (mocks/settings-regroup.html, TPLS). The database
 * CHECK (migrations/0018) and the web app's list (web/src/lib/invoices.ts) must name the same ten.
 */
export const TEMPLATE_LAYOUTS = ["standard", "modern", "compact", "minimal", "ledger", "executive", "sidebar", "accent", "due", "boxed"] as const;
export type TemplateLayout = (typeof TEMPLATE_LAYOUTS)[number];

export const TEMPLATE_OPTIONS_DEFAULT: TemplateOptions = {
  showTaxIds: true,
  showPaymentMethods: true,
  showNotes: true,
  showApprover: false,
  showSeal: false,
  useIcon: false,
  accent: "#1f6feb",
  footer: "",
};

export interface TemplateRecord {
  id: string;
  name: string;
  layout: TemplateLayout;
  title: string;
  options: TemplateOptions;
}

export function parseTemplateOptions(raw: string): TemplateOptions {
  const parsed = TemplateOptionsSchema.partial().safeParse(JSON.parse(raw));
  return { ...TEMPLATE_OPTIONS_DEFAULT, ...(parsed.success ? parsed.data : {}) };
}
