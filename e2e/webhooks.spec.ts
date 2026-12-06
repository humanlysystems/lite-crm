import { expect, test } from "@playwright/test";
import { freshIpHeader, seedUser, setCompanyName, signInLink } from "./support";

// The receiver is a reserved .example name that never resolves, so the first try fails and the delivery
// waits for its retry. That is enough to see a real delivery go through the queue and to replay it, without
// sending anything off this machine.
const RECEIVER = `https://hooks-${Math.random().toString(36).slice(2, 8)}.acme.example/crm`;
const SHORT = RECEIVER.replace("https://", "");

// With a company name set, an Admin's first sign-in skips the "What's your company called?" dialog.
test.beforeEach(() => setCompanyName("Acme Labs"));

test("an Admin adds an outgoing webhook, sends a test event, sees the delivery and replays it", async ({ page }) => {
  const admin = seedUser("admin", "Ada Admin");
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(admin.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});

  await page.goto("/settings/webhooks/outgoing");
  await page.getByRole("button", { name: "Add outgoing webhook" }).click();
  const add = page.getByRole("dialog", { name: "Add outgoing webhook" });
  await add.getByLabel("Address").fill("http://insecure.acme.example/x");
  await add.getByRole("button", { name: "Add webhook" }).click();
  await expect(add.getByRole("alert")).toHaveText("Webhooks are sent over HTTPS only.");

  await add.getByLabel("Address").fill(RECEIVER);
  await add.getByLabel("A deal is won").check();
  await add.getByRole("button", { name: "Add webhook" }).click();
  const ready = page.getByRole("dialog", { name: "Webhook ready" });
  await expect(ready.getByLabel("Signing secret.")).toHaveText(/^whsec_/);
  await ready.getByRole("button", { name: "Done" }).click();

  const row = page.locator(".list .item").filter({ hasText: SHORT });
  await expect(row).toContainText("A lead comes in, A deal is won. Nothing sent yet.");
  await row.getByRole("button", { name: `Deliveries for ${SHORT}` }).click();

  const sheet = page.getByRole("dialog", { name: SHORT });
  await sheet.getByRole("button", { name: "Send test event" }).click();
  const deliveries = sheet.getByLabel("Deliveries", { exact: true });
  // The local queue runs the job within a few seconds; the unreachable receiver leaves it waiting to retry.
  await expect(async () => {
    await sheet.getByRole("button", { name: "Refresh" }).click();
    await expect(deliveries.locator(".item").first()).toContainText("Retrying", { timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(deliveries.locator(".item").first()).toContainText("Couldn't connect to the receiver. 1 try");

  await deliveries.getByRole("button", { name: /^Replay Test event/ }).click();
  await expect(deliveries.locator(".item")).toHaveCount(2);
  await expect(deliveries.locator(".item").first()).toContainText("Test event (replay)");
});

test("each person can turn notification email off", async ({ page }) => {
  const rep = seedUser("sales", "Sam Sales");
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(rep.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});

  await page.goto("/settings/profile/profile");
  const toggle = page.getByLabel("Email me about my work");
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel("Email me about my work")).not.toBeChecked();
});
