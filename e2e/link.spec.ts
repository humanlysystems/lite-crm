import { expect, test } from "@playwright/test";
import { seedUser, setCompanyName, signInLink } from "./support";

test.beforeEach(() => setCompanyName("Acme Labs"));

test("the link asks before signing in, then offers a passkey", async ({ page }) => {
  const { id } = seedUser("sales");
  await page.goto(signInLink(id));
  // The token is gone from the address bar before anything else happens.
  await expect(page).toHaveURL(/\/auth\/link$/);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Add a passkey?" })).toBeVisible();
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page).toHaveURL(/\/leads$/);
});

test("a used link is refused with a way forward", async ({ page, context }) => {
  const { id, email } = seedUser("sales");
  const link = signInLink(id);
  await page.goto(link);
  // The page names the account before the click.
  await expect(page.getByText(`Continue to sign in as ${email} on this device.`)).toBeVisible();
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Add a passkey?" })).toBeVisible();
  await context.clearCookies();

  const second = await context.newPage();
  // The page checks the link as it opens, so a used one says so before any click.
  await second.goto(link);
  await expect(second.getByRole("button", { name: "Sign in" })).toHaveCount(0);
  await expect(second.getByRole("alert")).toHaveText("This sign-in link has expired or was already used. Request a new one.");
  await second.getByRole("link", { name: "Request a new link" }).click();
  await expect(second.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("a link without a token explains itself", async ({ page }) => {
  await page.goto("/auth/link");
  await expect(page.getByRole("alert")).toHaveText("This sign-in link is incomplete. Request a new one.");
});
