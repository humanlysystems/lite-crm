import { expect, type Page, test } from "@playwright/test";
import { freshIpHeader, query, seedUser, setCompanyName, signInLink, sql } from "./support";

test.beforeEach(() => setCompanyName("Acme Labs"));
test.afterEach(() => sql("DELETE FROM settings WHERE key IN ('session_idle_minutes', 'session_max_hours')"));

async function signIn(page: Page, userId: string) {
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(userId));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
}

test("an Admin sets session limits in Settings › Security and sees where the defaults come from", async ({ page }) => {
  const admin = seedUser("admin");
  await signIn(page, admin.id);
  await page.goto("/settings/security");

  await expect(page.getByRole("heading", { name: "Where the defaults come from" })).toBeVisible();
  await expect(page.getByLabel("Require a passkey for everyone")).toBeVisible();

  const idle = page.getByLabel("Sign out after no use for");
  await expect(idle).toHaveValue("15");
  await idle.selectOption("240");
  await expect(page.getByRole("status")).toHaveText("Saved.");
  // Past NIST's AAL2 figures, the pane says so.
  await expect(page.getByRole("note")).toContainText("your risk");
  expect(query<{ value: string }>("SELECT value FROM settings WHERE key = 'session_idle_minutes'")[0]?.value).toBe("240");
});
