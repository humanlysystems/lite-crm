import { expect, type Locator, type Page, test } from "@playwright/test";
import { freshIpHeader, seedUser, setCompanyName, signInLink, sql } from "./support";

async function signInAs(page: Page, role: "admin" | "manager" | "sales" | "accounts", name: string) {
  const user = seedUser(role, name);
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
  return user;
}

const tag = () => Math.random().toString(36).slice(2, 8);

test.beforeEach(() => {
  setCompanyName("Acme Labs");
  // Approval is workspace-wide: reset so only the approval test sees it on.
  sql("DELETE FROM settings WHERE key IN ('currencies', 'invoice_approval')");
  // No default tax rate, so a new line starts with no tax: on phones the mock hides the line's tax picker,
  // and the first rate the Accounts test adds would otherwise become the default for later tests.
  sql("UPDATE tax_rates SET is_default = 0");
});

test.afterAll(() => sql("DELETE FROM settings WHERE key = 'invoice_approval'"));

/** A won deal with a saved one-line draft invoice (12,000, no tax), left open on the draft's page. */
async function wonDealDraft(page: Page, name: string) {
  await page.goto("/pipeline");
  await page.getByRole("button", { name: "New deal" }).click();
  const sheet = page.getByRole("dialog", { name: "New deal" });
  await sheet.getByLabel("Name").fill(name);
  await sheet.getByLabel("Amount").fill("12000");
  await sheet.getByRole("button", { name: "Create deal" }).click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Mark won" }).click();
  await page.getByRole("dialog", { name: "Mark as won" }).getByRole("button", { name: "Mark won" }).click();
  await expect(page.getByRole("status").getByText(/^Won on/)).toBeVisible();
  await page.getByRole("button", { name: "Create invoice" }).click();
  await expect(toolbarHeading(page)).toHaveText("New invoice");
  // Edit puts the paper in edit mode; who it's billed to moves into the side panel while editing.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const side = page.getByRole("complementary", { name: "Invoice details" });
  await side.getByLabel("Company or person").fill("Initech");
  await side.getByLabel("Email it goes to").fill("ap@initech.example");
  const paper = page.getByRole("form", { name: "Edit draft" });
  await paper.getByLabel("Line 1 description").fill("Support plan");
  await paper.getByLabel("Line 1 unit price").fill("12000");
  await chooseNoTaxWhereShown(paper);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(paperFrame(page).getByText("USD 12,000.00").first()).toBeVisible();
}

/**
 * Picks "No tax" on line 1 where the tax column shows. The mock hides that column on phones, so there the line
 * keeps its starting tax, which beforeEach makes "No tax" by clearing the default rate.
 */
async function chooseNoTaxWhereShown(paper: Locator) {
  const lineTax = paper.getByLabel("Line 1 tax");
  // The paper is already drawn (the line's other fields were just filled), so isVisible needn't wait.
  if (await lineTax.isVisible()) await lineTax.selectOption({ label: "No tax" });
}

/** The invoice paper as the server draws it (preview, public link and PDF share it). */
const paperFrame = (page: Page) => page.frameLocator("iframe.paper-frame");
// A direct child: the toolbar's Saving… / Saved indicator holds a .status of its own.
const toolbarStatus = (page: Page) => page.locator(".toolbar > .status");
// The invoice's number (or "New invoice") in the toolbar. The mock hides it on phones, so tests read its text
// rather than its visibility, and scope it to the toolbar so an open sheet's own heading isn't matched too.
const toolbarHeading = (page: Page) => page.locator(".toolbar h2");

test("Accounts sets up a tax rate and payment link; business profile details stay read-only for them", async ({ page }) => {
  await signInAs(page, "accounts", "Avery Accounts");
  // Accounts reads the CRM but doesn't edit it, and has the billing pages. The old Tax link lands on Invoices › Tax rates.
  await page.goto("/settings/tax");
  await expect(page).toHaveURL(/\/settings\/invoices\/tax-rates$/);
  const rate = `Tax ${tag()}`;
  await page.getByRole("button", { name: "Add rate" }).click();
  const rateSheet = page.getByRole("dialog", { name: "Add rate" });
  // Exact: each part of the rate has its own "Part N name" field as well.
  await rateSheet.getByLabel("Name", { exact: true }).fill(rate);
  await rateSheet.getByLabel("Part 1 percent").fill("5");
  await rateSheet.getByRole("button", { name: "Add rate" }).click();
  // Exact: the row's "Prints as …" line repeats the label.
  await expect(page.getByText(`${rate} 5%`, { exact: true })).toBeVisible();
  await expect(page.getByText(`Prints as ${rate} 5%`)).toBeVisible();
  // Templates: the mock's cards, each drawn from the server's sample paper. A card opens the wide preview;
  // "Copy and edit" starts a new template from it. Nothing is saved, so the default stays as other tests expect.
  await page.getByRole("link", { name: "Templates", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/invoices\/templates$/);
  const cards = page.getByLabel("Invoice templates");
  await expect(cards.getByRole("button", { name: "Preview Amount first" })).toBeVisible();
  await cards.getByRole("button", { name: "Preview Ledger" }).click();
  const preview = page.getByRole("dialog", { name: "Ledger" });
  await expect(preview.frameLocator("iframe.tpl-paper").getByText("Meridian Insurance")).toBeVisible();
  await preview.getByRole("button", { name: "Copy and edit" }).click();
  const editor = page.getByRole("dialog", { name: "New template" });
  await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("Ledger copy");
  await expect(editor.getByLabel("Layout")).toHaveValue("ledger");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await expect(editor).toHaveCount(0);

  // Payment methods is online payment only; bank accounts belong to a business profile.
  await page.goto("/settings/payment-details");
  await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  const link = `Card ${tag()}`;
  await page.getByRole("button", { name: "Add online method" }).click();
  const linkSheet = page.getByRole("dialog", { name: "Add online method" });
  await linkSheet.getByLabel("Name on invoice").fill(link);
  await linkSheet.getByLabel("Link").fill("https://pay.example/acme");
  await linkSheet.getByRole("button", { name: "Add method" }).click();
  await expect(page.getByLabel("Online payment")).toContainText(link);

  // Business profiles: Accounts open them for tax IDs, bank accounts and numbers, but only an Admin changes the
  // details or adds a profile. The old Numbering link lands on the list.
  await page.goto("/settings/invoices/numbering");
  await expect(page).toHaveURL(/\/settings\/business$/);
  await expect(page.getByRole("button", { name: "Add business profile" })).toHaveCount(0);
  await page.getByRole("button", { name: /^Edit / }).first().click();
  await expect(page.getByLabel("Legal name")).toBeDisabled();
  await page.getByRole("link", { name: "Tax IDs", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add ID" })).toBeVisible();
  await page.getByRole("link", { name: "Invoice numbers", exact: true }).click();
  await expect(page.getByLabel("Next invoice number")).toHaveValue(/\d{4}$/);
  await page.getByRole("link", { name: "Bank accounts", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add bank account" })).toBeVisible();
});

test("a draft shows the picked template's look while it's being edited", async ({ page }) => {
  await signInAs(page, "sales", "Tia Template");
  await wonDealDraft(page, `Ledger deal ${tag()}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("complementary", { name: "Invoice details" }).getByLabel("Template").selectOption("template-ledger");
  // The editor draws the server's Ledger rules straight away, before anything is saved: shaded head, Mono figures.
  const paper = page.getByRole("form", { name: "Edit draft" });
  await expect(paper).toHaveClass(/\btpl-ledger\b/);
  await expect(paper.locator("th").first()).toHaveCSS("background-color", "rgb(243, 245, 248)");
  await expect(paper.locator("td.r").first()).toHaveCSS("font-family", /IBM Plex Mono/);
  // And back: Standard has no shaded head.
  await page.getByRole("complementary", { name: "Invoice details" }).getByLabel("Template").selectOption("template-standard");
  await expect(paper.locator("th").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});

test("a won deal becomes an invoice: edit the draft, send it, share the link, mark it paid", async ({ page, context, isMobile }) => {
  await signInAs(page, "sales", "Sam Sales");
  const name = `Invoice deal ${tag()}`;
  await page.goto("/pipeline");
  await page.getByRole("button", { name: "New deal" }).click();
  const sheet = page.getByRole("dialog", { name: "New deal" });
  await sheet.getByLabel("Name").fill(name);
  await sheet.getByLabel("Amount").fill("12000");
  await sheet.getByRole("button", { name: "Create deal" }).click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  // Only won deals offer invoices.
  await expect(page.getByRole("button", { name: "Create invoice" })).toHaveCount(0);

  await page.getByRole("button", { name: "Mark won" }).click();
  await page.getByRole("dialog", { name: "Mark as won" }).getByRole("button", { name: "Mark won" }).click();
  await expect(page.getByRole("status").getByText(/^Won on/)).toBeVisible();

  await page.getByRole("button", { name: "Create invoice" }).click();
  await expect(toolbarHeading(page)).toHaveText("New invoice");
  await expect(toolbarStatus(page)).toHaveText("Draft");
  await expect(paperFrame(page).getByText("Draft. Not sent yet.")).toBeVisible();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const side = page.getByRole("complementary", { name: "Invoice details" });
  await side.getByLabel("Company or person").fill("Globex Corporation");
  await side.getByLabel("Email it goes to").fill("ap@globex.example");
  const paper = page.getByRole("form", { name: "Edit draft" });
  await paper.getByLabel("Line 1 description").fill("Annual licence");
  await paper.getByLabel("Line 1 quantity").fill("2");
  await paper.getByLabel("Line 1 unit price").fill("6000");
  // No tax, so the total is exactly the lines (other tests may have added default rates).
  await chooseNoTaxWhereShown(paper);
  await expect(paper.getByLabel("Totals")).toContainText("USD 12,000.00");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(paperFrame(page).getByText("Globex Corporation")).toBeVisible();

  await page.getByRole("button", { name: "Send invoice" }).click();
  const send = page.getByRole("dialog", { name: "Send this invoice?" });
  await expect(send).toContainText("ap@globex.example");
  await expect(send).toContainText("USD 12,000.00 to Globex Corporation.");
  await send.getByRole("button", { name: "Send" }).click();
  const heading = toolbarHeading(page);
  await expect(heading).toHaveText(/^INV-\d{4,}$/);
  const number = (await heading.textContent())!;
  await expect(toolbarStatus(page)).toHaveText("Sent");
  await expect(page.getByRole("button", { name: "Delete draft" })).toHaveCount(0);

  // While Send's email job is mailing the link (it renders the PDF first, slow on CI), a new link is refused with
  // "The email is being sent. Try again in a moment." (409): try again, as a person would, until the sheet opens.
  const linkSheet = page.getByRole("dialog", { name: "Link to this invoice" });
  await expect(async () => {
    await page.getByRole("button", { name: "Copy invoice link" }).click();
    await expect(linkSheet).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000, intervals: [1_000, 2_000] });
  const url = await linkSheet.getByLabel("Link").inputValue();
  expect(url).toMatch(/\/i\/[A-Za-z0-9_-]{43}$/);
  await linkSheet.getByRole("button", { name: "Done" }).click();

  // Anyone with the link sees the invoice without signing in.
  const visitor = await context.browser()!.newContext();
  const publicPage = await visitor.newPage();
  // Same path on the server under test: APP_ORIGIN in local dev may differ from the address Playwright uses.
  await publicPage.goto(new URL(new URL(url).pathname, page.url()).toString());
  await expect(publicPage.getByText(number)).toBeVisible();
  await expect(publicPage.getByText("Globex Corporation")).toBeVisible();
  await visitor.close();

  await page.getByRole("button", { name: "Mark paid" }).click();
  const paid = page.getByRole("dialog", { name: "Mark as paid" });
  await expect(paid).toContainText(`${number}, USD 12,000.00.`);
  await paid.getByLabel("Note").fill("Wire ref 4471");
  await paid.getByRole("button", { name: "Mark paid" }).click();
  await expect(toolbarStatus(page)).toHaveText("Paid");
  await expect(page.getByLabel("History").getByText(/Marked paid by .*Wire ref 4471/)).toBeVisible();

  await page.goto("/invoices");
  // Phones keep All, Sent and Overdue; a paid invoice shows under All there.
  await page.getByRole("button", { name: isMobile ? "All" : "Paid", exact: true }).click();
  await expect(page.getByLabel("Invoices").getByText(number)).toBeVisible();
});

test("an invoice waits for approval, and gets its number when the approver approves it", async ({ page }) => {
  // An Admin turns approval on (Managers and Accounts can't: they write invoices, so they don't set the rule that
  // checks them). The approver is a Manager with the Can approve invoices permission.
  const approver = await signInAs(page, "manager", "Ada Approver");
  sql(`UPDATE users SET can_approve_invoices = 1 WHERE id = '${approver.id}'`);
  await signInAs(page, "admin", "Abe Admin");
  await page.goto("/settings/approval");
  await expect(page).toHaveURL(/\/settings\/invoices\/approval$/);
  await page.getByLabel("Invoices need approval").selectOption("all");
  // The approvers row shows once the rule is saved.
  await expect(page.getByRole("button", { name: "Change approvers" })).toBeVisible();

  await signInAs(page, "sales", "Sid Sales");
  const name = `Approval deal ${tag()}`;
  await wonDealDraft(page, name);
  const draftUrl = page.url();
  await page.getByRole("button", { name: "Send for approval" }).click();
  await page.getByRole("dialog", { name: "Send for approval?" }).getByRole("button", { name: "Send for approval" }).click();
  await expect(toolbarStatus(page)).toHaveText("Waiting for approval");
  // No number while it waits, and the sender can't approve their own; they can only withdraw it.
  await expect(toolbarHeading(page)).not.toHaveText(/^INV-/);
  await expect(page.getByRole("button", { name: "Approve and send" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Withdraw" })).toBeVisible();

  // Sign the same approver back in (signInAs would seed a new person).
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(approver.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});

  await page.goto("/approvals");
  const mine = page.getByRole("table", { name: "Approvals" });
  await expect(mine).toContainText("Invoice: Initech");
  await mine.getByText("Invoice: Initech").first().click();
  await expect(page).toHaveURL(draftUrl);
  // Approve acts at once, as in the mock: no dialog.
  await page.getByRole("button", { name: "Approve and send" }).click();
  await expect(toolbarHeading(page)).toHaveText(/^INV-\d{4,}$/);
  await expect(toolbarStatus(page)).toHaveText("Sent");
  await expect(page.locator(".route").getByText("Ada Approver")).toBeVisible();
});
