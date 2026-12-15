import { expect, test, type Page } from "@playwright/test";
import { seedUser, setCompanyName, freshIpHeader, signInLink, sql } from "./support";

async function signInAs(page: Page, role: "admin" | "manager" | "sales" | "viewer", name = "Test Person") {
  const user = seedUser(role, name);
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});
  return user;
}

const tag = () => Math.random().toString(36).slice(2, 8);

/** Creates a deal from the pipeline's New deal sheet and lands on its page. */
async function newDeal(page: Page, name: string, amount = "48000") {
  await page.goto("/pipeline");
  await page.getByRole("button", { name: "New deal" }).click();
  const sheet = page.getByRole("dialog", { name: "New deal" });
  await sheet.getByLabel("Name").fill(name);
  await sheet.getByLabel("Amount").fill(amount);
  await sheet.getByRole("button", { name: "Create deal" }).click();
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
}

const column = (page: Page, stage: string) => page.getByRole("region", { name: stage });

test.beforeEach(() => {
  setCompanyName("Acme Labs");
  // Every test starts from USD only, as a fresh install does.
  sql("DELETE FROM settings WHERE key = 'currencies'");
});

test("convert a lead into a contact, a company and a deal", async ({ page }) => {
  await signInAs(page, "sales", "Sam Ortiz");
  const company = `Arcadia ${tag()}`;
  await page.goto("/leads");
  await page.getByRole("button", { name: "New lead" }).click();
  const form = page.getByRole("dialog", { name: "New lead" });
  await form.getByLabel("Name").fill("Priya Natarajan");
  await form.getByLabel("Email").fill(`priya-${tag()}@${company.toLowerCase().replace(" ", "-")}.example`);
  await form.getByLabel("Company").fill(company);
  await form.getByRole("button", { name: "Add lead" }).click();

  await page.getByRole("button", { name: "Convert to deal" }).click();
  const sheet = page.getByRole("dialog", { name: "Convert to deal" });
  await expect(sheet.getByLabel("New company name")).toHaveValue(company);
  await sheet.getByLabel("Amount").fill("250000");
  await sheet.getByRole("button", { name: "Convert" }).click();

  await expect(page).toHaveURL(/\/deals\/[0-9A-Z]{26}$/);
  await expect(page.getByRole("heading", { name: company, level: 1 })).toBeVisible();
  // The amount's currency label beside it; the Currency row in Details says the same.
  await expect(page.locator(".amount small")).toHaveText("USD");
  await expect(page.getByLabel("Currency")).toHaveValue("USD");
  await expect(page.getByText("Created from lead Priya Natarajan")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open the lead" })).toBeVisible();
});

test("move a deal with the card menu", async ({ page }) => {
  await signInAs(page, "sales");
  const name = `Menu deal ${tag()}`;
  await newDeal(page, name);
  await page.goto("/pipeline");
  await column(page, "Discovery").getByRole("button", { name: `Move ${name}` }).click();
  await page.getByRole("menuitem", { name: "Proposal" }).click();
  await expect(column(page, "Proposal").getByRole("article", { name })).toBeVisible();
  await expect(column(page, "Discovery").getByRole("article", { name })).toHaveCount(0);
});

test("move a deal by dragging its card", async ({ page, isMobile }) => {
  test.skip(isMobile, "dragging is checked with a mouse; touch uses the same pointer code");
  await signInAs(page, "sales");
  const name = `Drag deal ${tag()}`;
  await newDeal(page, name);
  await page.goto("/pipeline");
  const card = column(page, "Discovery").getByRole("article", { name });
  const target = column(page, "Evaluation");
  const from = (await card.boundingBox())!;
  const to = (await target.boundingBox())!;
  await page.mouse.move(from.x + 20, from.y + 20);
  await page.mouse.down();
  await page.mouse.move(from.x + 40, from.y + 30, { steps: 3 });
  await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 8 });
  await page.mouse.up();
  await expect(target.getByRole("article", { name })).toBeVisible();

  // The move is saved, not just drawn: it survives a reload and shows on the deal.
  await page.reload();
  // The card's name opens the deal; the middle of the card is its next-step button.
  await target.getByRole("article", { name }).getByText(name, { exact: true }).click();
  await expect(page.getByText("Moved from Discovery to Evaluation")).toBeVisible();
});

test("lost needs a reason; a closed deal reopens with a note", async ({ page }) => {
  await signInAs(page, "sales");
  const name = `Lost deal ${tag()}`;
  await newDeal(page, name);

  await page.getByRole("button", { name: "Mark lost" }).click();
  const lost = page.getByRole("dialog", { name: "Mark as lost" });
  await lost.getByRole("button", { name: "Mark lost" }).click();
  await expect(lost.getByText("Choose a reason to mark this deal lost.")).toBeVisible();
  await lost.getByText("Chose a competitor").click();
  await lost.getByLabel("Lost to competitor").fill("Rival Systems");
  await lost.getByRole("button", { name: "Mark lost" }).click();

  await expect(page.getByRole("status").getByText(/^Lost on/)).toBeVisible();
  await expect(page.getByText("Marked lost to Rival Systems")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark won" })).toHaveCount(0);

  await page.getByRole("button", { name: "Reopen" }).click();
  const reopen = page.getByRole("dialog", { name: "Reopen deal" });
  await reopen.getByLabel("Why reopen it?").fill("They came back after the budget review");
  await reopen.getByRole("button", { name: "Reopen" }).click();
  await expect(page.getByRole("button", { name: "Mark won" })).toBeVisible();
  await expect(page.getByText(/Reopened .*: They came back after the budget review/).first()).toBeVisible();
});

test("a running PoC asks for its outcome on Mark won; costs add up", async ({ page }) => {
  await signInAs(page, "sales");
  const name = `PoC deal ${tag()}`;
  await newDeal(page, name, "100000");

  await page.getByRole("button", { name: "Start a proof of concept" }).click();
  const poc = page.getByRole("dialog", { name: "Start a proof of concept" });
  await poc.getByLabel("Planned end").fill("2099-01-31");
  await poc.getByRole("textbox", { name: "Criterion 1" }).fill("SSO works for 40 users");
  await poc.getByRole("button", { name: "Start" }).click();
  await expect(page.getByRole("heading", { name: "Proof of concept" })).toBeVisible();
  // Controlled like the currency switches: it flips once the PoC has saved.
  await page.getByRole("checkbox", { name: "SSO works for 40 users" }).click();
  await expect(page.getByRole("checkbox", { name: "SSO works for 40 users" })).toBeChecked();

  for (const [what, amount] of [
    ["Cloud sandbox", "620"],
    ["Workshop travel", "940.50"],
  ]) {
    await page.getByRole("button", { name: "Add cost" }).click();
    const cost = page.getByRole("dialog", { name: "Add cost" });
    await cost.getByLabel("What was it for?").fill(what!);
    await cost.getByLabel("Amount").fill(amount!);
    await cost.getByRole("button", { name: "Add cost" }).click();
    await expect(cost).toBeHidden();
  }
  await expect(page.getByText("USD 1,560.50").first()).toBeVisible();

  await page.getByRole("button", { name: "Mark won" }).click();
  const won = page.getByRole("dialog", { name: "Mark as won" });
  await expect(won.getByText("The PoC is still running")).toBeVisible();
  await won.getByRole("button", { name: "Mark won" }).click();
  await expect(page.getByRole("status").getByText(/^Won on/)).toBeVisible();
  // The banner sums the cycle up, as in the mock.
  await expect(page.getByRole("status").getByText(/PoC ran \d+ days?\. Spent USD 1,560\.50 to win USD 100,000\./)).toBeVisible();
  await expect(page.locator(".poc .status")).toHaveText("Passed");
});

test("an Admin turns on a currency and makes it the default", async ({ page }) => {
  await signInAs(page, "admin");
  await page.goto("/settings/currencies");
  await expect(page).toHaveURL(/\/settings\/general\/currencies$/);
  // The switches are controlled: they flip once the server has saved, so click and then wait for the state.
  await page.getByRole("checkbox", { name: "Euro" }).click();
  await expect(page.getByRole("checkbox", { name: "Euro" })).toBeChecked();
  // Find Euro's row by its code: the list keeps its A to Z order whatever the default.
  const euroDefault = page.locator(".list .item", { hasText: "EUR" }).getByRole("radio", { name: "Default" });
  await euroDefault.click();
  await expect(euroDefault).toBeChecked();
  await expect(page.locator(".pane-head").getByText("Saved")).toBeVisible();
  await page.reload();
  // Still the default after a reload, and the rows haven't moved: AED leads, A to Z.
  await expect(page.locator(".list .item", { hasText: "EUR" }).getByRole("radio", { name: "Default" })).toBeChecked();
  await expect(page.locator(".list .item .code").first()).toHaveText("AED");
  // The default can't be switched off: the app would otherwise pick a new default nobody chose.
  await page.getByRole("checkbox", { name: "Euro" }).click();
  await expect(page.getByRole("alert")).toContainText("EUR is the default. Pick another default first");
  await expect(page.getByRole("checkbox", { name: "Euro" })).toBeChecked();

  // A new deal starts in its business profile's default currency (USD here); Details' Currency moves it to EUR.
  const name = `Euro deal ${tag()}`;
  await newDeal(page, name, "5000");
  await expect(page.getByLabel("Currency")).toHaveValue("USD");
  await page.getByLabel("Currency").selectOption("EUR");
  await expect(page.getByLabel("Currency")).toHaveValue("EUR");
  await expect(page.locator(".amount small")).toHaveText("EUR");
});

test("a Manager can give a deal to someone else; Sales can't", async ({ page, browser }) => {
  const colleague = seedUser("sales", `Colleague ${tag()}`);
  await signInAs(page, "sales");
  const name = `Owner deal ${tag()}`;
  await newDeal(page, name);
  const dealUrl = page.url();
  const owner = page.getByRole("combobox", { name: "Owner" });
  await expect(owner.getByRole("option", { name: new RegExp(colleague.email.slice(0, 8)) }).or(owner.locator(`option[value="${colleague.id}"]`))).toBeDisabled();

  const context = await browser.newContext({ baseURL: "http://localhost:8787" });
  const managerPage = await context.newPage();
  await signInAs(managerPage, "manager");
  await managerPage.goto(dealUrl);
  await managerPage.getByRole("combobox", { name: "Owner" }).selectOption(colleague.id);
  await expect(managerPage.getByText(/Assigned to Colleague/)).toBeVisible();
  await context.close();
});
