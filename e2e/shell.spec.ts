import { expect, test, type Page } from "@playwright/test";
import { seedUser, setCompanyName, freshIpHeader, signInLink } from "./support";

async function signInAs(page: Page, role: "admin" | "sales" | "viewer", name = "Test Person") {
  const user = seedUser(role, name);
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
  return user;
}

test("first Admin sign-in asks for the company name, then the sidebar shows it", async ({ page, isMobile }) => {
  setCompanyName(null);
  await signInAs(page, "admin");
  await expect(page.getByRole("heading", { name: "What's your company called?" })).toBeVisible();
  await page.getByLabel("Company name").fill("Acme Labs");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "What's your company called?" })).toBeHidden();
  if (!isMobile) await expect(page.getByRole("complementary", { name: "Main" }).getByText("Acme Labs")).toBeVisible();
});

test("non-Admins are never asked; the sidebar falls back to Lite CRM", async ({ page, isMobile }) => {
  test.skip(isMobile, "sidebar is desktop only");
  setCompanyName(null);
  await signInAs(page, "sales");
  await expect(page.getByRole("heading", { name: "What's your company called?" })).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "Main" }).getByText("Lite CRM", { exact: true }).first()).toBeVisible();
});

test("desktop sidebar navigates and marks the current page", async ({ page, isMobile }) => {
  test.skip(isMobile, "sidebar is desktop only");
  setCompanyName("Acme Labs");
  await signInAs(page, "sales", "Marco Neri");
  const sidebar = page.getByRole("complementary", { name: "Main" });
  await sidebar.getByRole("link", { name: "Pipeline" }).click();
  await expect(page).toHaveURL(/\/pipeline$/);
  await expect(page.getByRole("heading", { name: "Pipeline" })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Pipeline" })).toHaveAttribute("aria-current", "page");
  await expect(sidebar.getByText("Marco Neri")).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Lite CRM", exact: true })).toHaveAttribute("href", "https://litecrm.org");
});

test("phone tab bar is the mock's five tabs; the other pages sit at the top of Settings", async ({ page, isMobile }) => {
  test.skip(!isMobile, "tab bar is phone only");
  setCompanyName("Acme Labs");
  await signInAs(page, "sales");
  const tabs = page.getByRole("navigation", { name: "Main" });
  await expect(tabs.getByRole("link")).toHaveText(["Leads", "Pipeline", "Tasks", "Contacts", "Settings"]);
  await tabs.getByRole("link", { name: "Tasks" }).click();
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await tabs.getByRole("link", { name: "Settings" }).click();
  const more = page.getByRole("navigation", { name: "More" });
  await expect(more.getByRole("link", { name: "Approvals" })).toHaveCount(0);
  await more.getByRole("link", { name: "Companies" }).click();
  await expect(page.getByRole("heading", { name: "Companies" })).toBeVisible();
  await expect(tabs.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
});

test("an unknown path inside the app says so", async ({ page }) => {
  setCompanyName("Acme Labs");
  await signInAs(page, "viewer");
  await page.goto("/nowhere");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test("a saved name and email switch stay after leaving Your profile, and the sidebar shows the new name", async ({ page, isMobile }) => {
  test.skip(isMobile, "sidebar is desktop only");
  setCompanyName("Acme Labs");
  await signInAs(page, "sales", "Marco Neri");
  await page.goto("/settings/profile/profile");
  const sidebar = page.getByRole("complementary", { name: "Main" });

  await page.getByLabel("Name", { exact: true }).fill("Marco Rossi");
  await page.getByLabel("Name", { exact: true }).press("Enter");
  await expect(sidebar.getByText("Marco Rossi")).toBeVisible();
  const notifySaved = page.waitForResponse((response) => response.url().endsWith("/api/me/notify-email") && response.ok());
  await page.getByRole("checkbox", { name: "Email me about my work" }).click();
  await notifySaved;

  await page.getByRole("link", { name: "Passkeys", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/profile\/passkeys$/);
  await page.getByRole("link", { name: "Profile", exact: true }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Marco Rossi");
  await expect(page.getByRole("checkbox", { name: "Email me about my work" })).not.toBeChecked();
});
