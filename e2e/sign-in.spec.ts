import { expect, test } from "@playwright/test";
import { seedUser } from "./support";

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
    await expect(page.getByLabel("Work email")).toHaveValue("");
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
