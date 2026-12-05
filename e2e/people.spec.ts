import { expect, type Locator, test, type Page } from "@playwright/test";
import { seedUser, setCompanyName, freshIpHeader, signInLink, sql } from "./support";

/** The row's pill: the mock shows it on desktop and hides it on phones, where only its text is checked. */
async function expectPill(pill: Locator, isMobile: boolean) {
  if (isMobile) await expect(pill).toBeAttached();
  else await expect(pill).toBeVisible();
}

async function signInAs(page: Page, role: "admin" | "sales") {
  const user = seedUser(role);
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
  return user;
}

test.beforeEach(() => setCompanyName("Acme Labs"));

test("an Admin invites a person, changes their role and deactivates them", async ({ page, isMobile }) => {
  await signInAs(page, "admin");
  await page.goto("/settings/people");
  await page.getByRole("button", { name: "Invite person" }).click();
  const email = `invitee-${Date.now()}@acme.example`;
  const dialog = page.getByRole("dialog", { name: "Invite person" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Name").fill("Jo Doyle");
  await dialog.getByLabel("Role").selectOption("viewer");
  await dialog.getByRole("button", { name: "Send invite" }).click();

  const row = page.locator(".item", { hasText: email });
  await expect(row).toBeVisible();
  await expectPill(row.getByText("Invited, not signed in yet"), isMobile);
  await row.getByLabel("Role for Jo Doyle").selectOption("sales");
  await expect(row.getByLabel("Role for Jo Doyle")).toHaveValue("sales");

  // Everything else about a person is in the sheet their row opens.
  await row.getByRole("button", { name: "Open Jo Doyle" }).click();
  const sheet = page.getByRole("dialog", { name: "Jo Doyle" });
  await sheet.getByRole("button", { name: "Deactivate" }).click();
  await page.getByRole("button", { name: "Deactivate Jo Doyle" }).click();
  await expectPill(row.getByText("Deactivated"), isMobile);
  await sheet.getByRole("button", { name: "Reactivate" }).click();
  await expect(row.getByText("Deactivated")).toHaveCount(0);
});

test("People is not offered to non-Admins", async ({ page }) => {
  await signInAs(page, "sales");
  await page.goto("/settings/people");
  // Sales can open Import and export, so they land on its first tab; the rail has no People.
  await expect(page).toHaveURL(/\/settings\/data\/import$/);
  await expect(page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "People" })).toHaveCount(0);
});

test("an Admin gives a salesperson Accounts as well, and the sheet closes with its Esc pill", async ({ page, isMobile }) => {
  await signInAs(page, "admin");
  const rep = seedUser("sales");
  // Someone who has signed in: until then the row's one pill says "Invited, not signed in yet" instead.
  sql(`UPDATE users SET first_signed_in_at = '${new Date().toISOString()}' WHERE id = '${rep.id}'`);
  await page.goto("/settings/people");
  const row = page.locator(".item", { hasText: rep.email });
  await row.getByRole("button", { name: /^Open / }).click();
  const sheet = page.getByRole("dialog");
  // The switch shows what the server holds, so it flips once the save comes back.
  await sheet.getByLabel("Also Accounts").click();
  await expect(sheet.getByLabel("Also Accounts")).toBeChecked();
  await sheet.getByLabel("Can approve invoices").click();
  await expect(sheet.getByLabel("Can approve invoices")).toBeChecked();
  await sheet.getByRole("button", { name: "Close" }).click();
  await expect(sheet).toBeHidden();
  await expectPill(row.getByText("Approves invoices"), isMobile);
});

test("your own role can't be changed, and your sheet has no Deactivate or Reset passkeys", async ({ page }) => {
  const admin = await signInAs(page, "admin");
  await page.goto("/settings/people");
  const mine = page.locator(".item", { hasText: `${admin.email}` }).filter({ hasText: "(you)" });
  await expect(mine).toBeVisible();
  await expect(mine.getByRole("combobox")).toBeDisabled();
  await mine.getByRole("button", { name: /^Open / }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("button", { name: "Deactivate" })).toHaveCount(0);
  await expect(sheet.getByRole("button", { name: "Reset passkeys" })).toHaveCount(0);
});
