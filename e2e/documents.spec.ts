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
  // Opening the link sends the first code by itself (the page posts it and comes back with ?m=sent).
  await page.waitForURL(/\?m=sent$/);
  await expect(page.getByRole("heading", { name: documentTitle, level: 1 })).toBeVisible();
  await expect(page.getByText(/asked you to review and sign this\. We sent a 6-digit code to/)).toBeVisible();
  // No document before the code.
  await expect(page.getByRole("button", { name: "Sign", exact: true })).toHaveCount(0);
  sql(`UPDATE signer_codes SET code_hash = '${sha256(`${row!.id}:246810`)}' WHERE recipient_id = '${row!.id}'`);
  // A pasted or autofilled code spreads across the six boxes.
  await page.getByLabel("Digit 1").fill("246810");
  await expect(page.getByLabel("Digit 6")).toHaveValue("0");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: /^Sign as / })).toBeVisible();
  const sign = page.getByRole("button", { name: "Sign", exact: true });
  await expect(sign).toBeDisabled();
  await page.getByLabel("Type your full name").fill(typedName);
  await page.getByLabel(/I agree to sign electronically/).check();
  await sign.click();
  await expect(page.getByRole("heading", { name: "Signed", level: 1 })).toBeVisible();
  await expect(page.getByText(`Thank you, ${typedName}.`, { exact: false })).toBeVisible();
}

/** Adds one card to the draft's route through the "Add person" sheet. */
async function addPerson(page: Page, role: "Approve" | "Sign" | "Copy", person: { id?: string; name?: string; email?: string }) {
  await page.getByRole("button", { name: "Add person" }).click();
  const sheet = page.getByRole("dialog", { name: "Add person" });
  await sheet.getByLabel("Role").selectOption({ label: role });
  if (person.id) await sheet.getByLabel("Person").selectOption(person.id);
  if (person.name) await sheet.getByLabel("Name").fill(person.name);
  if (person.email) await sheet.getByLabel("Email").fill(person.email);
  await sheet.getByRole("button", { name: "Add" }).click();
  await expect(sheet).toHaveCount(0);
}

test.beforeEach(() => setCompanyName("Acme Labs"));

test("an NDA goes from a deal through approval and two signatures to a verified signed PDF", async ({ page, context, isMobile }) => {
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
  // The Send document page: a draft, previewed, with one primary action.
  const status = page.locator(".toolbar .status");
  await expect(status).toHaveText("Draft");
  const sendForSigning = page.getByRole("button", { name: "Send for signing" });

  const title = `${templateName} for ${dealName}`;
  // The deal has no company: the preview marks the field, and Send is blocked until it's filled.
  await expect(page.getByRole("article", { name: "Document" }).locator("mark.f.missing")).toHaveText("{{client.company}}");
  await expect(page.getByText(/\{\{client\.company\}\} is empty on this deal/)).toBeVisible();
  await expect(sendForSigning).toBeDisabled();
  // The mock hides Edit on phones (preview only), so the text is fixed at desktop width.
  const phoneViewport = page.viewportSize();
  if (isMobile) await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("group", { name: "Mode" }).getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Document text").fill("## Mutual NDA\n\nBetween Acme Labs and Initech.");
  await page.getByRole("group", { name: "Mode" }).getByRole("button", { name: "Preview" }).click();
  if (isMobile && phoneViewport) await page.setViewportSize(phoneViewport);
  await expect(page.getByText(/is empty on this deal/)).toHaveCount(0);

  await addPerson(page, "Approve", { id: approver.id });
  await addPerson(page, "Sign", { name: "Peter Gibbons", email: "peter@initech.example" });
  await addPerson(page, "Sign", { id: director.id });
  await expect(page.getByLabel("Route").getByRole("listitem")).toHaveCount(3);
  await sendForSigning.click();
  const sendSheet = page.getByRole("dialog", { name: "Send for signing?" });
  await expect(sendSheet.getByText(/It goes first to Lee Legal\./)).toBeVisible();
  await sendSheet.getByRole("button", { name: "Send" }).click();
  await expect(status).toHaveText("Waiting for approval");
  const documentUrl = page.url();

  // The approver approves in the app, from Approvals.
  await signInAs(page, approver.id);
  await page.goto("/approvals");
  await page.getByRole("table", { name: "Approvals" }).getByText(`Document: ${title}`).click();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.getByRole("dialog", { name: "Approve this document?" }).getByRole("button", { name: "Approve" }).click();
  await expect(page.getByLabel("Route").getByText(/approved/)).toBeVisible();
  await expect(page.locator(".toolbar .status")).toHaveText("Signing");

  // The client signs, then our director countersigns, each through their own link and code.
  const visitor = await context.browser()!.newContext({ baseURL: new URL(page.url()).origin });
  const signerPage = await visitor.newPage();
  await expect.poll(() => query(`SELECT 1 FROM documents WHERE title = '${title}' AND original_sha256 IS NOT NULL`).length, { timeout: 30_000 }).toBe(1);
  await signThroughLink(signerPage, title, "peter@initech.example", "Peter Gibbons");
  await signThroughLink(signerPage, title, director.email, "Dana Director");

  // Completed, with a signed PDF whose hash /verify recognises.
  await page.goto(documentUrl);
  await expect(page.locator(".toolbar .status")).toHaveText("Completed");
  await expect.poll(async () => {
    await page.reload();
    // count() does not wait, so wait for the page to load the document before looking for the hash.
    await expect(page.locator(".toolbar .status")).toHaveText("Completed");
    return page.locator('[data-hash="final"]').count();
  }, { timeout: 45_000 }).toBe(1);
  await expect(page.getByRole("link", { name: "Download signed PDF" })).toBeVisible();
  await expect(page.getByRole("article", { name: "Document" }).getByText("Certificate of completion is attached as the last page.", { exact: false })).toBeVisible();
  const finalHash = (await page.locator('[data-hash="final"]').textContent())!;
  await signerPage.goto("/verify");
  await signerPage.getByLabel("SHA-256").fill(finalHash);
  await signerPage.getByRole("button", { name: "Check" }).click();
  await expect(signerPage.getByText(/Matched\./)).toBeVisible();
  await visitor.close();
});
