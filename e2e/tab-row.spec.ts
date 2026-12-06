import { expect, test } from "@playwright/test";
import { freshIpHeader, seedUser, setCompanyName, signInLink } from "./support";

// The settings tab row follows the mock: no scroll bar, and never scrolls up and down. On phones a long row
// (Security's four tabs) scrolls sideways only, with no bar showing.
test("the settings tab row never scrolls up and down, and shows no scroll bar", async ({ page }) => {
  setCompanyName("Acme Labs");
  const user = seedUser("admin");
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});

  for (const path of ["/settings/general/regional", "/settings/security", "/settings/people/people"]) {
    await page.goto(path);
    const row = page.locator(".pane .tabs-inline").first();
    await expect(row).toBeVisible();
    const box = await row.evaluate((el: HTMLElement) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      // A visible scroll bar takes room: offsetHeight then exceeds clientHeight beyond the 1px bottom border.
      barRoom: el.offsetHeight - el.clientHeight - (Number.parseFloat(getComputedStyle(el).borderBottomWidth) || 0),
      overflowY: getComputedStyle(el).overflowY,
    }));
    // Desktop: the mock's row, which can't scroll at all (its tabs' underline overlaps the row's line by 1px).
    // Phones: it scrolls sideways only, so nothing may stick out below.
    expect(["visible", "hidden"], path).toContain(box.overflowY);
    if (box.overflowY !== "visible") expect(box.scrollHeight, path).toBeLessThanOrEqual(box.clientHeight);
    expect(box.barRoom, path).toBe(0);
  }
});
