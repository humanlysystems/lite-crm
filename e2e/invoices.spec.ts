import { expect, type Page, test } from "@playwright/test";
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
  await expect(page.getByRole("heading", { name: "New invoice", level: 2 })).toBeVisible();
  // Edit puts the paper in edit mode; who it's billed to moves into the side panel while editing.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const side = page.getByRole("complementary", { name: "Invoice details" });
  await side.getByLabel("Company or person").fill("Initech");
  await side.getByLabel("Email it goes to").fill("ap@initech.example");
  const paper = page.getByRole("form", { name: "Edit draft" });
  await paper.getByLabel("Line 1 description").fill("Support plan");
  await paper.getByLabel("Line 1 unit price").fill("12000");
  await paper.getByLabel("Line 1 tax").selectOption({ label: "No tax" });
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(paperFrame(page).getByText("USD 12,000.00").first()).toBeVisible();
}

/** The invoice paper as the server draws it (preview, public link and PDF share it). */
const paperFrame = (page: Page) => page.frameLocator("iframe.paper-frame");
const toolbarStatus = (page: Page) => page.locator(".toolbar .status");

test("Accounts sets up a tax rate and payment link; the business profile stays read-only for them", async ({ page }) => {
  await signInAs(page, "accounts", "Avery Accounts");
  // Accounts reads the CRM but doesn't edit it, and has the billing panes. The old Tax link lands on Invoices.
  await page.goto("/settings/tax");
  await expect(page).toHaveURL(/\/settings\/invoices$/);
  const rate = `Tax ${tag()}`;
  await page.getByRole("button", { name: "Add rate" }).click();
  const rateSheet = page.getByRole("dialog", { name: "Add rate" });
  await rateSheet.getByLabel("Name").fill(rate);
  await rateSheet.getByLabel("Part 1 percent").fill("5");
  await rateSheet.getByRole("button", { name: "Add rate" }).click();
  await expect(page.getByText(`${rate} 5%`)).toBeVisible();
  await expect(page.getByText(`Prints as ${rate} 5%`)).toBeVisible();
  await expect(page.getByLabel("Next invoice number")).toHaveValue(/\d{4}$/);

  await page.goto("/settings/payment-details");
  await expect(page).toHaveURL(/\/settings\/payment-methods$/);
  const link = `Card ${tag()}`;
  await page.getByRole("button", { name: "Add online method" }).click();
  const linkSheet = page.getByRole("dialog", { name: "Add online method" });
  await linkSheet.getByLabel("Name on invoice").fill(link);
  await linkSheet.getByLabel("Link").fill("https://pay.example/acme");
  await linkSheet.getByRole("button", { name: "Add method" }).click();
  await expect(page.getByLabel("Online payment")).toContainText(link);

  // Business profile: Accounts open it for the tax IDs, but only an Admin changes the details.
  await page.getByRole("link", { name: "Business profile" }).click();
  await expect(page.getByLabel("Legal name")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Add ID" })).toBeVisible();
});

test("a won deal becomes an invoice: edit the draft, send it, share the link, mark it paid", async ({ page, context }) => {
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
  await expect(page.getByRole("heading", { name: "New invoice", level: 2 })).toBeVisible();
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
  await paper.getByLabel("Line 1 tax").selectOption({ label: "No tax" });
  await expect(paper.getByLabel("Totals")).toContainText("USD 12,000.00");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(paperFrame(page).getByText("Globex Corporation")).toBeVisible();

  await page.getByRole("button", { name: "Send invoice" }).click();
  const send = page.getByRole("dialog", { name: "Send this invoice?" });
  await expect(send).toContainText("ap@globex.example");
  await expect(send).toContainText("USD 12,000.00 to Globex Corporation.");
  await send.getByRole("button", { name: "Send" }).click();
  const heading = page.getByRole("heading", { level: 2 });
  await expect(heading).toHaveText(/^INV-\d{4,}$/);
  const number = (await heading.textContent())!;
  await expect(toolbarStatus(page)).toHaveText("Sent");
  await expect(page.getByRole("button", { name: "Delete draft" })).toHaveCount(0);

  await page.getByRole("button", { name: "Copy invoice link" }).click();
  const linkSheet = page.getByRole("dialog", { name: "Link to this invoice" });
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
  await page.getByRole("button", { name: "Paid" }).click();
  await expect(page.getByLabel("Invoices").getByText(number)).toBeVisible();
});

test("an invoice waits for approval, and gets its number when the approver approves it", async ({ page }) => {
  // The approver is a Manager with the Can approve invoices permission, and turns approval on (Accounts can't:
  // they write invoices, so they don't set the rule that checks them).
  const approver = await signInAs(page, "manager", "Ada Approver");
  sql(`UPDATE users SET can_approve_invoices = 1 WHERE id = '${approver.id}'`);
  await page.goto("/settings/approval");
  await expect(page).toHaveURL(/\/settings\/invoices$/);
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
  await expect(page.getByRole("heading", { level: 2 })).not.toHaveText(/^INV-/);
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
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(/^INV-\d{4,}$/);
  await expect(toolbarStatus(page)).toHaveText("Sent");
  await expect(page.locator(".route").getByText("Ada Approver")).toBeVisible();
});
