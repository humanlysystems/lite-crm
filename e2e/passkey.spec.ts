import { expect, test } from "@playwright/test";
import { seedUser, setCompanyName, signInLink, sql } from "./support";

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, "the virtual authenticator runs in the desktop project only");
  setCompanyName("Acme Labs");
});

test("add a passkey on first sign-in, sign out, sign back in with it, then rename and remove it", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  const { id, email } = seedUser("sales", "Aisha Khan");
  await page.goto(signInLink(id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page).toHaveURL(/\/leads$/);

  await page.goto("/settings/profile/passkeys");
  await expect(page.getByText("Passkey", { exact: true })).toBeVisible();
  // Sign out is on Your profile's Sessions tab.
  await page.getByRole("link", { name: "Sessions", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  // With a passkey on file, Continue opens its prompt at once: no second click.
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Work email").press("Enter");
  // Five round trips (two bot checks, start, options, verify) before the app opens: more than the default wait.
  await expect(page).toHaveURL(/\/leads$/, { timeout: 15_000 });

  // When that prompt fails (here: this device no longer holds the passkey), both choices show, with no error.
  await page.goto("/settings/profile/sessions");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await cdp.send("WebAuthn.clearCredentials", { authenticatorId });
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Work email").press("Enter");
  await expect(page.getByRole("button", { name: "Sign in with passkey" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/leads$/);

  // Back in through an emailed link to manage the passkey (the server still holds it).
  await page.goto(signInLink(id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.goto("/settings/profile/passkeys");
  await page.getByRole("button", { name: "Rename Passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename passkey" });
  await dialog.getByLabel("Name").fill("Work laptop");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Work laptop")).toBeVisible();

  await page.getByRole("button", { name: "Remove Work laptop" }).click();
  await page.getByRole("button", { name: "Remove passkey" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
});

test("when Admins must use a passkey, a new Admin can only add one before reaching the app", async ({ page }) => {
  // Runs alone (workers: 1), so turning the requirement on here can't reach another test; it's off again after.
  sql("UPDATE settings SET value = '1' WHERE key = 'require_passkey_admins'");
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
    const { id } = seedUser("admin", "Nia Newadmin");
    await page.goto(signInLink(id));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("heading", { name: "Add a passkey to continue" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Not now" })).toHaveCount(0);
    await page.getByRole("button", { name: "Add passkey" }).click();
    await expect(page).toHaveURL(/\/leads$/);
  } finally {
    sql("UPDATE settings SET value = '0' WHERE key = 'require_passkey_admins'");
  }
});
