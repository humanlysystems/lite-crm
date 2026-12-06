import { expect, test, type Page } from "@playwright/test";
import { freshIpHeader, seedUser, signInLink, sql } from "./support";

test.describe("sign-in screen", () => {
  test("signed out, every app path lands on Sign in with no company name", async ({ page }) => {
    await page.goto("/leads");
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(page).toHaveTitle("Sign in");
    await expect(page.getByText("Only people invited by an admin can sign in.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "/privacy");
    await expect(page.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
    await expect(page.getByRole("link", { name: "Security" })).toHaveAttribute("href", "/security");
    const credit = page.getByRole("link", { name: "Lite CRM is free and open source." });
    await expect(credit).toHaveAttribute("href", "https://litecrm.org");
    await expect(credit).toHaveAttribute("rel", "noopener");
  });

  test("email first, then Sign in emails a link", async ({ page }) => {
    const { email } = seedUser("sales");
    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Work email").press("Enter");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Check your email" })).toBeVisible();
    await expect(page.getByText(email)).toBeVisible();
    await page.getByRole("button", { name: "Use a different email" }).click();
    // As in the mock: the email stays, focused, ready to correct.
    await expect(page.getByLabel("Work email")).toHaveValue(email);
    await expect(page.getByLabel("Work email")).toBeFocused();
  });

  test("someone without a passkey sees only Sign in", async ({ page }) => {
    const { email } = seedUser("viewer");
    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill(email);
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with passkey" })).toHaveCount(0);
  });

  test("the legal pages open from the sign-in screen and lead back", async ({ page }) => {
    await page.goto("/sign-in");
    await page.getByRole("link", { name: "Privacy" }).click();
    await expect(page.getByRole("heading", { name: "Privacy" })).toBeVisible();
    await page.getByRole("link", { name: "Back to sign in" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });
});

test.describe("signed-out state", () => {
  async function signInToProfile(page: Page, userId: string) {
    await page.setExtraHTTPHeaders(freshIpHeader());
    await page.goto(signInLink(userId));
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Not now" }).click();
    await page.setExtraHTTPHeaders({});
    await expect(page).toHaveURL(/\/leads$/);
    await page.goto("/settings/profile/profile");
  }

  test("signing out in one tab sends the other tab to Sign in", async ({ page, context }) => {
    const { id } = seedUser("sales");
    await signInToProfile(page, id);
    const other = await context.newPage();
    await other.goto("/leads");
    await expect(other).toHaveURL(/\/leads$/);

    await page.getByRole("link", { name: "Sessions", exact: true }).click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(other).toHaveURL(/\/sign-in$/);
    await expect(other.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });

  test("a session that ends while the app is open goes back to Sign in on the next call", async ({ page }) => {
    const { id } = seedUser("sales");
    await signInToProfile(page, id);
    sql(`UPDATE sessions SET revoked_at = '2000-01-01T00:00:00.000Z' WHERE user_id = '${id}'`);
    // Any call answered 401 signs the whole app out, not just the screen that made it.
    await page.getByRole("checkbox", { name: "Email me about my work" }).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });
});
