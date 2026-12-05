import type { InvoiceView } from "./render";
import type { TemplateRecord } from "./templates";

// The fixed sample invoice that Settings › Invoices › Templates draws each template's card with (mock:
// mocks/settings-regroup.html, invoiceHtml). It goes through the same renderer as a real invoice, so a card
// looks exactly like the paper that template prints. Nothing here comes from the workspace's own records:
// the card is a picture of the layout, not of anyone's data, and Accounts can open it without the seal rights
// that the real seal needs.

/** A round stamp in the template's accent, standing in for the uploaded seal (the mock's ".seal" ring). */
function sampleSealDataUrl(accent: string): string {
  // The accent is validated as #rrggbb (TemplateOptionsSchema), so it can't break out of the SVG attribute.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<circle cx="50" cy="50" r="46" fill="none" stroke="${accent}" stroke-width="3"/>` +
    `<circle cx="50" cy="50" r="38" fill="none" stroke="${accent}" stroke-width="1"/>` +
    `<g fill="${accent}" font-family="sans-serif" font-weight="700" font-size="12" text-anchor="middle">` +
    `<text x="50" y="40">ACME</text><text x="50" y="55">LABS</text><text x="50" y="70" font-size="9">DUBAI</text></g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const VAT = (amountMinor: number) => [{ name: "VAT", rateBp: 500, amountMinor }];

/** The mock's sample: Acme Labs bills Meridian Insurance three lines with 5% VAT, sent and approved. */
export function sampleInvoiceView(template: Pick<TemplateRecord, "layout" | "title" | "options">): InvoiceView {
  return {
    kind: "invoice",
    number: "2026-0042",
    status: "sent",
    issueDate: "2026-12-05",
    dueDate: "2027-01-04",
    currency: "AED",
    seller: {
      name: "Acme Labs",
      legalName: "Acme Labs FZ-LLC",
      email: "billing@acme.example",
      address: "Office 1402\nDubai",
      country: "United Arab Emirates",
      taxIds: [{ label: "TRN", value: "100 2345 6789 0003" }],
      logo: null,
      icon: null,
    },
    billTo: {
      name: "Meridian Insurance",
      contactName: "Layla Haddad",
      address: "Level 9, Gate Village 4\nDubai, UAE",
      taxIds: [{ label: "TRN", value: "100 9876 5432 0003" }],
    },
    lines: [
      { description: "Compliance automation, milestone 1\nDesign and set-up", quantityMilli: 1000, unitPriceMinor: 2_000_000, taxes: VAT(100_000), subtotalMinor: 2_000_000, taxLabel: "VAT 5%" },
      { description: "Platform licence\n12 months, 50 seats", quantityMilli: 1000, unitPriceMinor: 480_000, taxes: VAT(24_000), subtotalMinor: 480_000, taxLabel: "VAT 5%" },
      { description: "Onboarding workshop\n2 days on site", quantityMilli: 2000, unitPriceMinor: 60_000, taxes: VAT(6_000), subtotalMinor: 120_000, taxLabel: "VAT 5%" },
    ],
    subtotalMinor: 2_600_000,
    taxes: VAT(130_000),
    totalMinor: 2_730_000,
    notes: "",
    paymentMethods: {
      bankAccounts: [
        {
          label: "AED account",
          holder: "Acme Labs FZ-LLC",
          bankName: "Emirates NBD",
          bankAddress: "",
          iban: "AE07 0331 2345 6789 0123 456",
          swift: "EBILAEAD",
          accountNumber: "",
          routingCode: "",
        },
      ],
      paymentLinks: [],
    },
    template: { layout: template.layout, title: template.title, options: template.options },
    creditsNumber: null,
    paidAt: null,
    approvedBy: { name: "Nadia Saleh", at: "2026-12-05", role: "Accounts" },
    seal: sampleSealDataUrl(template.options.accent),
    sealPending: false,
    approvalNeeded: false,
    approverNames: null,
    payOnline: false,
  };
}
