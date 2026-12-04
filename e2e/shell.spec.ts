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

test("phone tab bar, with Companies, Settings and the credit under More", async ({ page, isMobile }) => {
  test.skip(!isMobile, "tab bar is phone only");
  setCompanyName("Acme Labs");
  await signInAs(page, "sales");
  const tabs = page.getByRole("navigation", { name: "Main" });
  await tabs.getByRole("link", { name: "Tasks" }).click();
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await tabs.getByRole("button", { name: "More" }).click();
  await expect(page.getByRole("link", { name: "Lite CRM is free and open source." })).toBeVisible();
  await page.getByRole("link", { name: "Companies" }).click();
  await expect(page.getByRole("heading", { name: "Companies" })).toBeVisible();
});

test("an unknown path inside the app says so", async ({ page }) => {
  setCompanyName("Acme Labs");
  await signInAs(page, "viewer");
  await page.goto("/nowhere");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});
