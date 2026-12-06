import type { BankAccountBlock, InvoiceView } from "./render";
import type { TemplateRecord } from "./templates";

// The sample invoice that Settings › Invoices › Templates draws each template's card with (mock:
// mocks/settings-regroup.html, invoiceHtml). It goes through the same renderer as a real invoice, so a card
// looks exactly like the paper that template prints. The seller block, currency and bank come from the default
// business profile (sampleIssuer in repo.ts); the client, lines and approver are made up. The seal is a drawn
// stamp, not the uploaded one, so Accounts can open the card without the seal rights the real seal needs.

/** The default profile's side of the sample: built by sampleIssuer in repo.ts. */
export interface SampleIssuer {
  seller: InvoiceView["seller"];
  currency: string;
  bankAccounts: BankAccountBlock[];
}

const xmlText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A round stamp in the template's accent with the seller's first two words, standing in for the uploaded seal. */
function sampleSealDataUrl(accent: string, sellerName: string): string {
  // Cut by code points, not UTF-16 units: half an emoji would make encodeURIComponent throw.
  const words = sellerName.toUpperCase().split(/\s+/).filter(Boolean).slice(0, 2).map((w) => xmlText([...w].slice(0, 10).join("")));
  const [first = "", second = ""] = words;
  // The accent is validated as #rrggbb (TemplateOptionsSchema), so it can't break out of the SVG attribute; the
  // name is escaped as XML text.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<circle cx="50" cy="50" r="46" fill="none" stroke="${accent}" stroke-width="3"/>` +
    `<circle cx="50" cy="50" r="38" fill="none" stroke="${accent}" stroke-width="1"/>` +
    `<g fill="${accent}" font-family="sans-serif" font-weight="700" font-size="12" text-anchor="middle">` +
    `<text x="50" y="${second ? 47 : 54}">${first}</text>${second ? `<text x="50" y="62">${second}</text>` : ""}</g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const SALES_TAX = (amountMinor: number) => [{ name: "Sales tax", rateBp: 800, amountMinor }];

/** The mock's sample: the default profile bills Meridian Insurance three lines with 8% sales tax, sent and approved. */
export function sampleInvoiceView(template: Pick<TemplateRecord, "layout" | "title" | "options">, issuer: SampleIssuer): InvoiceView {
  return {
    kind: "invoice",
    number: "2026-0042",
    status: "sent",
    issueDate: "2026-12-05",
    dueDate: "2027-01-04",
    currency: issuer.currency,
    seller: issuer.seller,
    billTo: {
      name: "Meridian Insurance",
      contactName: "Sam Rivera",
      address: "Level 9, 200 Harbour Street",
      taxIds: [{ label: "Tax ID", value: "98 765 432 100" }],
    },
    lines: [
      { description: "Compliance automation, milestone 1\nDesign and set-up", quantityMilli: 1000, unitPriceMinor: 2_000_000, taxes: SALES_TAX(160_000), subtotalMinor: 2_000_000, taxLabel: "Sales tax 8%" },
      { description: "Platform licence\n12 months, 50 seats", quantityMilli: 1000, unitPriceMinor: 480_000, taxes: SALES_TAX(38_400), subtotalMinor: 480_000, taxLabel: "Sales tax 8%" },
      { description: "Onboarding workshop\n2 days on site", quantityMilli: 2000, unitPriceMinor: 60_000, taxes: SALES_TAX(9_600), subtotalMinor: 120_000, taxLabel: "Sales tax 8%" },
    ],
    subtotalMinor: 2_600_000,
    taxes: SALES_TAX(208_000),
    totalMinor: 2_808_000,
    notes: "",
    paymentMethods: {
      bankAccounts: issuer.bankAccounts,
      paymentLinks: [],
    },
    template: { layout: template.layout, title: template.title, options: template.options },
    creditsNumber: null,
    paidAt: null,
    approvedBy: { name: "Jordan Lee", at: "2026-12-05", role: "Accounts" },
    seal: sampleSealDataUrl(template.options.accent, issuer.seller.name),
    sealPending: false,
    approvalNeeded: false,
    approverNames: null,
    payOnline: false,
  };
}
