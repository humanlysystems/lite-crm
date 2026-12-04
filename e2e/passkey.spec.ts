import { expect, test } from "@playwright/test";
import { seedUser, setCompanyName, signInLink } from "./support";

test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, "the virtual authenticator runs in the desktop project only");
  setCompanyName("Acme Labs");
});

test("add a passkey on first sign-in, sign out, sign back in with it, then rename and remove it", async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  const { id, email } = seedUser("sales", "Aisha Khan");
  await page.goto(signInLink(id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Add passkey" }).click();
  await expect(page).toHaveURL(/\/leads$/);

  await page.goto("/settings/profile");
  await expect(page.getByText("Passkey", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Work email").press("Enter");
  await page.getByRole("button", { name: "Sign in with passkey" }).click();
  await expect(page).toHaveURL(/\/leads$/);

  await page.goto("/settings/profile");
  await page.getByRole("button", { name: "Rename Passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename passkey" });
  await dialog.getByLabel("Name").fill("Work laptop");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Work laptop")).toBeVisible();

  await page.getByRole("button", { name: "Remove Work laptop" }).click();
  await page.getByRole("button", { name: "Remove passkey" }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
});
