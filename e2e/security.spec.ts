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

test("an Admin sets session limits and passkey rules under Settings › Security", async ({ page }) => {
  const admin = seedUser("admin");
  await signIn(page, admin.id);
  // Security opens on its first tab, Signing in, where the passkey switches live.
  await page.goto("/settings/security");
  await expect(page).toHaveURL(/\/settings\/security\/sign-in$/);
  await expect(page.getByLabel("Require a passkey for everyone")).toBeVisible();

  await page.getByRole("link", { name: "Session limits" }).click();
  await expect(page).toHaveURL(/\/settings\/security\/sessions$/);
  await expect(page.getByText(/NIST SP 800-63B-4/)).toBeVisible();
  const idle = page.getByLabel("Sign out after no use for");
  await expect(idle).toHaveValue("15");
  await idle.selectOption("240");
  await expect(idle).toHaveValue("240");
  // The change shows Saving… then Saved at the top right of the page head.
  await expect(page.locator(".pane-head").getByText("Saved")).toBeVisible();
  // Past NIST's AAL2 figures, the pane says so.
  await expect(page.getByText(/your call and your risk/)).toBeVisible();
  expect(query<{ value: string }>("SELECT value FROM settings WHERE key = 'session_idle_minutes'")[0]?.value).toBe("240");
});
