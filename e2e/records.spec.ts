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

const tag = () => Math.random().toString(36).slice(2, 8);

async function addLead(page: Page, fields: { name: string; email?: string; company?: string; message?: string }) {
  await page.goto("/leads");
  await page.getByRole("button", { name: "New lead" }).click();
  const dialog = page.getByRole("dialog", { name: "New lead" });
  await dialog.getByLabel("Name").fill(fields.name);
  if (fields.email) await dialog.getByLabel("Email").fill(fields.email);
  if (fields.company) await dialog.getByLabel("Company").fill(fields.company);
  if (fields.message) await dialog.getByLabel("Message").fill(fields.message);
  await dialog.getByRole("button", { name: "Add lead" }).click();
  await expect(dialog).toBeHidden();
}

const panel = (page: Page) => page.getByRole("complementary", { name: "Leads: details" });

test.beforeEach(() => setCompanyName("Acme Labs"));

test("add a lead, work it, and see it on the timeline", async ({ page }) => {
  await signInAs(page, "sales", "Sam Ortiz");
  const name = `Halima ${tag()}`;
  await addLead(page, { name, email: `${tag()}@northwind.example`, company: "Northwind Bank", message: "Can we see a demo?" });

  // The new lead opens in the panel and sits in the list.
  await expect(page).toHaveURL(/\/leads\/[0-9A-Z]{26}$/);
  await expect(panel(page).getByRole("heading", { name })).toBeVisible();
  await expect(page.getByRole("table", { name: "Leads" }).getByText(name)).toBeVisible();

  await panel(page).getByLabel("Status").selectOption("working");
  await expect(panel(page).getByText("Status changed to Working by Sam Ortiz")).toBeVisible();

  await panel(page).getByRole("textbox", { name: "Note" }).fill("Called, wants pricing for three entities.");
  await panel(page).getByRole("button", { name: "Save" }).click();
  await expect(panel(page).getByText("Called, wants pricing for three entities.")).toBeVisible();

  await panel(page).getByRole("button", { name: "Task" }).click();
  await panel(page).getByRole("textbox", { name: "Task" }).fill("Send pricing");
  await panel(page).getByRole("button", { name: "Add task" }).click();
  const task = panel(page).getByRole("checkbox", { name: "Send pricing" });
  await task.check();
  await expect(task).toBeChecked();
});

test("a second submission within a day goes onto the open lead", async ({ page }) => {
  await signInAs(page, "sales");
  const email = `${tag()}@lumen.example`;
  await addLead(page, { name: "Tomás Ferreira", email });
  const firstUrl = page.url();
  await addLead(page, { name: "Tomás F", email, message: "Following up" });
  expect(page.url()).toBe(firstUrl);
  await expect(panel(page).getByRole("status")).toContainText("already sent something in the last 24 hours");
  await expect(panel(page).getByText("Submitted again")).toBeVisible();
});

test("a lead whose email belongs to a contact says so and links to it", async ({ page }) => {
  await signInAs(page, "sales");
  const email = `${tag()}@meridian.example`;
  await page.goto("/contacts");
  await page.getByRole("button", { name: "New contact" }).click();
  const dialog = page.getByRole("dialog", { name: "New contact" });
  await dialog.getByLabel("First name").fill("Grace");
  await dialog.getByLabel("Last name").fill("Liu");
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByRole("button", { name: "Add contact" }).click();
  await expect(page.getByRole("complementary", { name: "Contacts: details" }).getByRole("heading", { name: "Grace Liu" })).toBeVisible();

  await addLead(page, { name: "G. Liu", email });
  await panel(page).getByRole("link", { name: "Grace Liu" }).click();
  await expect(page).toHaveURL(/\/contacts\//);
  await expect(page.getByRole("complementary", { name: "Contacts: details" }).getByText("Leads with this email")).toBeVisible();
});

test("a company lists its people, added from its panel", async ({ page }) => {
  await signInAs(page, "admin");
  await page.goto("/companies");
  await page.getByRole("button", { name: "New company" }).click();
  const dialog = page.getByRole("dialog", { name: "New company" });
  const company = `Kessler ${tag()}`;
  await dialog.getByLabel("Name").fill(company);
  await dialog.getByLabel("Website domain").fill(`https://www.${tag()}.example/about`);
  await dialog.getByRole("button", { name: "Add company" }).click();
  const companyPanel = page.getByRole("complementary", { name: "Companies: details" });
  await expect(companyPanel.getByRole("heading", { name: company })).toBeVisible();

  await companyPanel.getByRole("button", { name: "Add contact" }).click();
  const contactDialog = page.getByRole("dialog", { name: "New contact" });
  await contactDialog.getByLabel("First name").fill("Jonas");
  await contactDialog.getByLabel("Last name").fill("Weber");
  await contactDialog.getByRole("button", { name: "Add contact" }).click();
  await expect(companyPanel.getByRole("link", { name: "Jonas Weber" })).toBeVisible();
});

test("search finds a lead and opens it", async ({ page, isMobile }) => {
  await signInAs(page, "sales");
  const name = `Priya ${tag()}`;
  await addLead(page, { name });
  await page.goto("/contacts");
  await expect(page.getByRole("heading", { name: "Contacts" })).toBeVisible();
  if (isMobile) {
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Settings" }).click();
    await page.getByRole("navigation", { name: "More" }).getByRole("button", { name: "Search" }).click();
  } else {
    await page.keyboard.press("ControlOrMeta+k");
  }
  const search = page.getByRole("dialog", { name: "Search" });
  await search.getByRole("searchbox", { name: "Search" }).fill(name.split(" ")[1]!);
  await search.getByRole("option", { name: new RegExp(name) }).click();
  await expect(page).toHaveURL(/\/leads\//);
  await expect(panel(page).getByRole("heading", { name })).toBeVisible();
});

test("a Viewer can read but not add or change", async ({ page }) => {
  const writer = await signInAs(page, "sales");
  void writer;
  const name = `Ethan ${tag()}`;
  await addLead(page, { name });
  const url = page.url();

  await page.context().clearCookies();
  await signInAs(page, "viewer");
  await page.goto(url);
  await expect(panel(page).getByRole("heading", { name })).toBeVisible();
  await expect(page.getByRole("button", { name: "New lead" })).toHaveCount(0);
  await expect(panel(page).getByLabel("Status")).toBeDisabled();
  await expect(panel(page).getByRole("form", { name: "Add to timeline" })).toHaveCount(0);
});

test("Escape and the close button shut the panel", async ({ page }) => {
  await signInAs(page, "sales");
  await addLead(page, { name: `Omar ${tag()}` });
  await panel(page).getByRole("button", { name: "Close" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await page.getByRole("table", { name: "Leads" }).getByRole("row").nth(1).click();
  await expect(page).toHaveURL(/\/leads\//);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/leads$/);
});
