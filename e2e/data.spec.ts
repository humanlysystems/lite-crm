import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { freshIpHeader, seedUser, setCompanyName, signInLink, sql } from "./support";

const q = (value: string) => `'${value.replaceAll("'", "''")}'`;

// With a company name set, an Admin's first sign-in skips the "What's your company called?" dialog.
test.beforeEach(() => setCompanyName("Acme Labs"));
// The own-records switch is workspace-wide; turn it back off so later tests see every record again.
test.afterEach(() => sql("DELETE FROM settings WHERE key = 'own_records_only'"));

async function signIn(page: Page, userId: string) {
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(userId));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
}

function seedLead(name: string, ownerId: string | null): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const email = `${id.slice(0, 8)}@lead.example`;
  sql(
    `INSERT INTO leads (id, name, email, owner_id, created_at, updated_at) VALUES (${q(id)}, ${q(name)}, ${q(email)}, ${ownerId ? q(ownerId) : "NULL"}, ${q(now)}, ${q(now)})`,
  );
  return id;
}

test("an Admin checks a Pipedrive file, imports it, exports leads and finds both in the audit log", async ({ page }) => {
  const admin = seedUser("admin", "Ada Admin");
  const tag = Math.random().toString(36).slice(2, 7);
  const csv = [
    "Person - Name,Person - Email - Work,Organization - Name,Lead - Title,Owner",
    `Grace ${tag},grace-${tag}@globex.example,Globex,Wants a demo,${admin.email}`,
    `Linus ${tag},linus-${tag}@initech.example,Initech,Pricing question,`,
    ",,Nobody Inc,,",
  ].join("\r\n");

  await signIn(page, admin.id);
  await page.goto("/settings/data/import");
  await page.getByLabel("CSV file").setInputFiles({ name: "pipedrive-leads.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });

  const check = page.getByLabel("Import check");
  await expect(check).toContainText("This looks like a Pipedrive export.");
  await expect(check.getByLabel("Column Person - Name")).toHaveValue("name");
  await expect(check.getByRole("status")).toContainText("2 leads will be added.");
  await expect(check.getByLabel("Rows that won't be imported")).toContainText("Row 4: No name or email");

  await check.getByRole("button", { name: "Import 2 leads" }).click();
  await expect(page.getByRole("status")).toContainText("Imported 2 leads.");

  // Export is the page's other tab, with its own URL.
  await page.getByRole("link", { name: "Export", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/data\/export$/);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download leads" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^leads.*\.csv$/);
  const exported = readFileSync(await download.path(), "utf8");
  expect(exported).toContain(`Grace ${tag}`);
  expect(exported).toContain(`Linus ${tag}`);

  // The old audit URL lands on Security › Audit log.
  await page.goto("/settings/audit");
  await expect(page).toHaveURL(/\/settings\/security\/audit$/);
  const entries = page.getByLabel("Audit entries");
  await expect(entries).toContainText("Import completed");
  await expect(entries).toContainText("Export downloaded");
});

test("Reports opens on Overview, then shows the Sales summary and switches period", async ({ page }) => {
  const manager = seedUser("manager", "Max Manager");
  await signIn(page, manager.id);
  await page.goto("/reports");
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Overview" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Sales" }).click();
  await expect(page).toHaveURL(/\/reports\/sales$/);
  const summary = page.getByLabel("Summary");
  await expect(summary).toContainText("Win rate");
  await expect(summary).toContainText("Cost per won deal");
  await page.getByLabel("Period").selectOption("all");
  await expect(page.getByLabel("Period")).toHaveValue("all");
  await expect(page.getByLabel("Open pipeline")).toBeVisible();
});

test("with own records on, a Sales rep sees only their leads and ticks off their task", async ({ page }) => {
  const admin = seedUser("admin", "Ada Admin");
  const rep = seedUser("sales", "Sam Sales");
  const tag = Math.random().toString(36).slice(2, 7);
  const mine = seedLead(`Mine ${tag}`, rep.id);
  seedLead(`Theirs ${tag}`, admin.id);
  const now = new Date().toISOString();
  sql(
    `INSERT INTO activities (id, type, subject, due_at, owner_id, lead_id, created_at, updated_at) VALUES (${q(randomUUID())}, 'task', ${q(`Call back ${tag}`)}, ${q(now)}, ${q(rep.id)}, ${q(mine)}, ${q(now)}, ${q(now)})`,
  );

  await signIn(page, admin.id);
  await page.goto("/settings/general/visibility");
  const toggle = page.getByLabel("Sales see only records they own");
  await toggle.click();
  await expect(toggle).toBeChecked();

  await page.context().clearCookies();
  await signIn(page, rep.id);
  await page.goto("/leads");
  await expect(page.getByText(`Mine ${tag}`)).toBeVisible();
  await expect(page.getByText(`Theirs ${tag}`)).toHaveCount(0);

  await page.goto("/tasks");
  const task = page.getByLabel(`Mark done: Call back ${tag}`);
  await expect(task).toBeVisible();
  await task.click(); // The row leaves this view once saved, so the box itself never shows ticked.
  await expect(page.getByText(`Call back ${tag}`)).toHaveCount(0);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText(`Call back ${tag}`)).toBeVisible();
});
