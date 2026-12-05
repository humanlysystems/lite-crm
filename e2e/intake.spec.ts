import { expect, test, type Page } from "@playwright/test";
import { seedUser, setCompanyName, freshIpHeader, signInLink, sql } from "./support";

async function signInAsAdmin(page: Page) {
  const user = seedUser("admin", "Ada Admin");
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
  return user;
}

const tag = () => Math.random().toString(36).slice(2, 8);
// The customer's site, served by page.route. Plain http on 127.0.0.1 (a different site from localhost:8787):
// an https page posting to the http dev server would be a scheme downgrade, and Chrome then sends Origin: null.
const CUSTOMER_SITE = "http://127.0.0.1:8799";

/** Adds a website (bot check off, so the test needs no Turnstile) and a form on it; returns the form's action URL. */
async function addSiteAndForm(page: Page, siteName: string, formName: string): Promise<string> {
  await page.goto("/settings/sites/websites");
  await page.getByRole("button", { name: "Add website" }).click();
  const siteSheet = page.getByRole("dialog", { name: "Add website" });
  await siteSheet.getByLabel("Name").fill(siteName);
  await siteSheet.getByLabel("Addresses forms are sent from").fill(CUSTOMER_SITE);
  await siteSheet.getByLabel("Bot check (Cloudflare Turnstile)").uncheck();
  await siteSheet.getByRole("button", { name: "Add website" }).click();
  await expect(siteSheet).toBeHidden();

  // The row's own button opens the site on the Forms tab; its Edit button ("Edit <site>") also contains the name, so match the
  // name only at the start of the accessible name.
  const siteNamePattern = new RegExp(`^${siteName.replaceAll(".", "\\.")}`);
  await page.getByRole("listitem").filter({ hasText: siteName }).getByRole("button", { name: siteNamePattern }).click();
  await page.getByRole("button", { name: "Add form" }).click();
  const formSheet = page.getByRole("dialog", { name: "Add form" });
  await formSheet.getByLabel("Name").fill(formName);
  await formSheet.getByRole("button", { name: "Add form" }).click();
  await expect(formSheet).toBeHidden();

  const code = await page.getByLabel("HTML form code").textContent();
  return code!.match(/action="([^"]+)"/)![1]!;
}

/** Serves a page on the customer's domain from the test itself, so the browser posts from a real foreign origin. */
async function serveCustomerPage(page: Page, path: string, html: string) {
  await page.route(`${CUSTOMER_SITE}${path}*`, (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html><html><body>${html}</body></html>` }));
}

test.beforeEach(() => setCompanyName("Acme Labs"));

// The fake customer page is served by page.route, which Chrome treats as a public address. Its Local Network
// Access check then blocks that page's script and fetch to the dev server on localhost. A real customer site
// and a deployed CRM are both public, so the check never applies outside this test.
test.use({ launchOptions: { args: ["--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights"] } });

test("a form on another website sends a lead that keeps its campaign", async ({ page }) => {
  await signInAsAdmin(page);
  const site = `acmelabs-${tag()}.example`;
  const action = await addSiteAndForm(page, site, "demo request");
  const email = `halima-${tag()}@northwind.example`;

  await serveCustomerPage(
    page,
    "/contact",
    `<form action="${action}" method="post">
       <input name="name" aria-label="Name"><input name="email" aria-label="Email"><input name="budget" aria-label="Budget">
       <input type="hidden" name="utm_campaign" value="gcc-q4"><button>Send</button>
     </form>`,
  );
  await page.goto(`${CUSTOMER_SITE}/contact`);
  await page.getByLabel("Name").fill("Halima Rahman");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Budget").fill("50k");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("heading", { name: "Thanks, we got it" })).toBeVisible();

  await page.goto("/leads");
  await page.getByText("Halima Rahman").first().click();
  await expect(page.getByRole("complementary").getByText(`${site} demo request`)).toBeVisible();
  await expect(page.getByText("gcc-q4")).toBeVisible();
  await expect(page.getByText("50k")).toBeVisible();
});

test("the embed script renders a form and sends it with fetch", async ({ page }) => {
  await signInAsAdmin(page);
  await addSiteAndForm(page, `embed-${tag()}.example`, "contact");
  await page.getByRole("button", { name: "Embed script" }).click();
  const snippet = (await page.getByLabel("Embed script code").textContent())!;
  const email = `tomas-${tag()}@lumen.example`;

  await serveCustomerPage(page, "/talk", snippet);
  await page.goto(`${CUSTOMER_SITE}/talk?utm_source=newsletter&utm_medium=email`);
  await page.getByLabel("Name").fill("Tomás Ferreira");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Thanks, we got it.")).toBeVisible();

  await page.goto("/leads");
  await page.getByText("Tomás Ferreira").first().click();
  // utm_medium=email from the page URL → channel Email; the page itself is kept as the landing page.
  const panel = page.getByRole("complementary");
  await expect(panel.locator("dt:text-is('Channel') + dd")).toHaveText("Email");
  await expect(panel.locator("dt:text-is('Landing page') + dd")).toContainText("/talk");
});

test("an API key is shown once and can be revoked", async ({ page, request }) => {
  await signInAsAdmin(page);
  await page.goto("/settings/api-keys");
  await page.getByRole("button", { name: "New key" }).click();
  const sheet = page.getByRole("dialog", { name: "New API key" });
  const name = `Partner portal ${tag()}`;
  await sheet.getByLabel("Name").fill(name);
  await sheet.getByRole("button", { name: "Create key" }).click();
  const key = (await page.getByLabel("Your API key.").textContent())!;
  expect(key).toMatch(/^lcrm_/);
  await page.getByRole("button", { name: "Done" }).click();

  const created = await request.post("/v1/leads", { headers: { Authorization: `Bearer ${key}` }, data: { name: "Priya", email: `priya-${tag()}@arcadia.example` } });
  expect(created.status()).toBe(201);

  await page.getByRole("button", { name: `Revoke ${name}` }).click();
  await page.getByRole("dialog", { name: `Revoke ${name}?` }).getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByText(name)).toHaveCount(0);
  const refused = await request.post("/v1/leads", { headers: { Authorization: `Bearer ${key}` }, data: { name: "Priya" } });
  expect(refused.status()).toBe(401);
});

test("an old session is asked to sign in again before making an API key", async ({ page }) => {
  const admin = await signInAsAdmin(page);
  // An hour old: past the 15-minute fresh-sign-in window, inside the 24-hour session limit, so still alive.
  sql(`UPDATE sessions SET created_at = '${new Date(Date.now() - 60 * 60_000).toISOString()}' WHERE user_id = '${admin.id}'`);
  await page.goto("/settings/api-keys");
  await page.getByRole("button", { name: "New key" }).click();
  const sheet = page.getByRole("dialog", { name: "New API key" });
  await sheet.getByLabel("Name").fill(`Partner portal ${tag()}`);
  await sheet.getByRole("button", { name: "Create key" }).click();
  await expect(sheet.getByText("For security, sign in again to do this.")).toBeVisible();
  await sheet.getByRole("button", { name: "Sign in again" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});
