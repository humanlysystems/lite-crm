import { expect, test } from "@playwright/test";
import { freshIpHeader, seedUser, setCompanyName, signInLink } from "./support";

// Every list row in Settings centres its parts on one line, as the mock's `.list .item { align-items: center }`:
// a currency code, a name with its note under it, a Default pick and a switch all share the row's middle.
// A stray margin on one part (a currency code once kept a 14px bottom margin) lifts it off that line.
test("every settings list row centres its parts on one line", async ({ page }) => {
  test.setTimeout(120_000);
  setCompanyName("Acme Labs");
  const user = seedUser("admin");
  await page.setExtraHTTPHeaders(freshIpHeader());
  await page.goto(signInLink(user.id));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("button", { name: "Not now" }).click();
  await page.setExtraHTTPHeaders({});

  await page.goto("/settings/general/regional");
  await expect(page.locator(".pane").first()).toBeVisible();
  const settingsPaths = async () =>
    page.locator('a[href^="/settings/"]').evaluateAll((links) => links.map((a) => new URL((a as HTMLAnchorElement).href).pathname));

  const toVisit = new Set(await settingsPaths());
  const visited = new Set<string>();
  let rowsChecked = 0;
  for (const path of toVisit) {
    if (visited.has(path)) continue;
    visited.add(path);
    await page.goto(path);
    await expect(page.locator(".pane").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    // A page's own tabs lead to more panes to check.
    for (const next of await settingsPaths()) toVisit.add(next);

    const offsets = await page.locator(".pane .list .item").evaluateAll((rows) =>
      rows.flatMap((row) => {
        const rowBox = row.getBoundingClientRect();
        const style = getComputedStyle(row);
        if (style.display !== "flex" || style.alignItems !== "center" || rowBox.height === 0) return [];
        const middle = rowBox.top + Number.parseFloat(style.paddingTop) + (rowBox.height - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom)) / 2;
        return Array.from(row.children)
          .filter((child) => (child as HTMLElement).offsetParent !== null && getComputedStyle(child).position !== "absolute")
          .map((child) => {
            const box = child.getBoundingClientRect();
            return { part: `${child.tagName.toLowerCase()}.${child.className}`, off: Math.abs(box.top + box.height / 2 - middle) };
          });
      }),
    );
    rowsChecked += offsets.length;
    for (const { part, off } of offsets) expect(off, `${path} ${part}`).toBeLessThanOrEqual(1.5);
  }
  expect(visited.size).toBeGreaterThan(10);
  expect(rowsChecked).toBeGreaterThan(0);
});
