import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { freshIpHeader, query, seedUser, setCompanyName, signInLink, sql } from "./support";

// Plan 10: a template, an NDA sent from a deal, our approver, the client and our director signing through
// /s/, and /verify matching the signed PDF. Local email can't be read, so the test puts a known signer link
// and a known code in D1 the way the Worker stores them (hashes only).

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const tag = () => Math.random().toString(36).slice(2, 8);

async function signInAs(page: Page, userId: string) {
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(userId));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
}

/** Gives a signer row a link we know, then signs through the public pages with a code we know. */
async function signThroughLink(page: Page, documentTitle: string, email: string, typedName: string) {
  const token = randomBytes(32).toString("hex");
  const [row] = query<{ id: string }>(
    `SELECT r.id FROM route_recipients r JOIN documents d ON d.id = r.subject_id WHERE d.title = '${documentTitle}' AND r.email = '${email}' AND r.status = 'waiting' AND r.role = 'sign'`,
  );
  expect(row).toBeTruthy();
  sql(`UPDATE route_recipients SET token_hash = '${sha256(token)}' WHERE id = '${row!.id}'`);
  // Each signer is a different visitor; one shared address would trip the signing rate limit across runs.
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(`/s/${token}`);
  await expect(page.getByText(documentTitle)).toBeVisible();
  // No document before the code.
  await expect(page.getByRole("button", { name: "Sign" })).toHaveCount(0);
  await page.getByRole("button", { name: "Email me a code" }).click();
  await expect(page.getByRole("status")).toHaveText(/We emailed you a code/);
  sql(`UPDATE signer_codes SET code_hash = '${sha256(`${row!.id}:246810`)}' WHERE recipient_id = '${row!.id}'`);
  await page.getByLabel("Code").fill("246810");
  await page.getByRole("button", { name: "Open the document" }).click();
  await expect(page.getByText(/Document SHA-256/)).toBeVisible();
  await page.getByLabel("Your full name").fill(typedName);
  await page.getByLabel(/I agree to sign this document electronically/).check();
  await page.getByRole("button", { name: "Sign", exact: true }).click();
  await expect(page.getByText(/signed this document|signed by everyone/)).toBeVisible();
}

test.beforeEach(() => setCompanyName("Acme Labs"));

test("an NDA goes from a deal through approval and two signatures to a verified signed PDF", async ({ page, context }) => {
  test.slow();
  // A Manager: they both edit templates and send documents (Sales send documents but don't edit templates).
  const sender = seedUser("manager", "Sol Sender");
  const approver = seedUser("accounts", "Lee Legal");
  // Picked by id below: the desktop and mobile runs each seed a user with these names.
  const director = seedUser("admin", "Dana Director");
  sql(`UPDATE users SET can_approve_documents = 1 WHERE id = '${approver.id}'`);

  await signInAs(page, sender.id);
  // A template, made in Settings.
  const templateName = `NDA ${tag()}`;
  await page.goto("/settings/documents");
  await page.getByRole("button", { name: "New template" }).click();
  const form = page.getByRole("form", { name: "Edit template" });
  await form.getByLabel("Name", { exact: true }).fill(templateName);
  await form.getByLabel("Type", { exact: true }).fill("NDA");
  await form.getByLabel("Text", { exact: true }).fill("## Mutual NDA\n\nBetween Acme Labs and {{client.company}}.");
  await form.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByLabel("Templates").getByText(templateName)).toBeVisible();

  // A deal, then Send document from it.
  const dealName = `NDA deal ${tag()}`;
  await page.goto("/pipeline");
  await page.getByRole("button", { name: "New deal" }).click();
  const sheet = page.getByRole("dialog", { name: "New deal" });
  await sheet.getByLabel("Name").fill(dealName);
  await sheet.getByRole("button", { name: "Create deal" }).click();
  await expect(page.getByRole("heading", { name: dealName, level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Send document" }).click();
  await page.getByRole("dialog", { name: "Send a document" }).getByRole("button", { name: new RegExp(templateName) }).click();
  await expect(page.getByRole("form", { name: "Edit document" })).toBeVisible();

  const title = `${templateName} for ${dealName}`;
  const editor = page.getByRole("form", { name: "Edit document" });
  // The deal has no company: the client field is left for the sender, and Send is blocked until it's filled.
  await expect(page.getByText(/Fill in before sending: \{\{client\.company\}\}/)).toBeVisible();
  await editor.getByLabel("Text", { exact: true }).fill("## Mutual NDA\n\nBetween Acme Labs and Initech.");
  await editor.getByRole("button", { name: "Add approver" }).click();
  await editor.getByLabel("Row 1 approver").selectOption(approver.id);
  await editor.getByRole("button", { name: "Add signer" }).click();
  await editor.getByLabel("Row 2 name").fill("Peter Gibbons");
  await editor.getByLabel("Row 2 email").fill("peter@initech.example");
  await editor.getByRole("button", { name: "Add signer" }).click();
  await editor.getByLabel("Row 3 person").selectOption(director.id);
  await editor.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByText(/Fill in before sending/)).toHaveCount(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("dialog", { name: "Send for signing?" }).getByRole("button", { name: "Send" }).click();
  await expect(page.locator(".invoice-head .status")).toHaveText("Out for signing");
  const documentUrl = page.url();

  // The approver approves in the app, from Approvals.
  await signInAs(page, approver.id);
  await page.goto("/approvals");
  await page.getByRole("table", { name: "Approvals" }).getByText(`Document: ${title}`).click();
  await page.getByRole("button", { name: "Approve" }).click();
  await page.getByRole("dialog", { name: "Approve this document?" }).getByRole("button", { name: "Approve" }).click();
  await expect(page.getByLabel("Route").getByText("Approved")).toBeVisible();

  // The client signs, then our director countersigns, each through their own link and code.
  const visitor = await context.browser()!.newContext({ baseURL: new URL(page.url()).origin });
  const signerPage = await visitor.newPage();
  await expect.poll(() => query(`SELECT 1 FROM documents WHERE title = '${title}' AND original_sha256 IS NOT NULL`).length, { timeout: 30_000 }).toBe(1);
  await signThroughLink(signerPage, title, "peter@initech.example", "Peter Gibbons");
  await signThroughLink(signerPage, title, director.email, "Dana Director");

  // Completed, with a signed PDF whose hash /verify recognises.
  await page.goto(documentUrl);
  await expect(page.locator(".invoice-head .status")).toHaveText("Signed");
  await expect.poll(async () => {
    await page.reload();
    // count() does not wait, so wait for the page to load the document before looking for the hash.
    await expect(page.locator(".invoice-head .status")).toHaveText("Signed");
    return page.getByText(/Signed PDF SHA-256/).count();
  }, { timeout: 45_000 }).toBe(1);
  const finalHash = (await page.locator(".hash-line code").last().textContent())!;
  await signerPage.goto("/verify");
  await signerPage.getByLabel("SHA-256").fill(finalHash);
  await signerPage.getByRole("button", { name: "Check" }).click();
  await expect(signerPage.getByText(/Matched\./)).toBeVisible();
  await visitor.close();
});
