import { expect, test, type Page } from "@playwright/test";
import { seedUser, setCompanyName, freshIpHeader, signInLink } from "./support";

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

test("an Admin invites a person, changes their role and deactivates them", async ({ page }) => {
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
  await row.getByLabel("Role for Jo Doyle").selectOption("sales");
  await expect(row.getByLabel("Role for Jo Doyle")).toHaveValue("sales");

  await row.getByRole("button", { name: "Deactivate" }).click();
  await page.getByRole("button", { name: "Deactivate Jo Doyle" }).click();
  await expect(row.getByText("Deactivated")).toBeVisible();
  await row.getByRole("button", { name: "Reactivate" }).click();
  await expect(row.getByText("Deactivated")).toHaveCount(0);
});

test("People is not offered to non-Admins", async ({ page }) => {
  await signInAs(page, "sales");
  await page.goto("/settings/people");
  await expect(page).toHaveURL(/\/settings\/profile$/);
  await expect(page.getByRole("link", { name: "People" })).toHaveCount(0);
});
