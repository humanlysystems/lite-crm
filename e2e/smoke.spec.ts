import { expect, test } from "@playwright/test";
import { seedUser, signInLink } from "./support";

test("the app shell loads from static assets for any path", async ({ page }) => {
  await page.goto("/some/deep/path");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("the Worker still answers the API", async ({ request }) => {
  expect(await (await request.get("/api/health")).json()).toEqual({ ok: true });
});

// Proves the seeding approach: rows written by `wrangler d1 execute --persist-to` are visible to the running dev server.
// If this fails, stop: every later spec depends on it.
test("a seeded user and sign-in token work against the running Worker", async ({ request, baseURL }) => {
  const { id, email } = seedUser("viewer");
  const token = signInLink(id).split("#token=")[1]!;
  const res = await request.post("/api/auth/redeem", {
    headers: { Origin: baseURL!, "X-Requested-With": "lite-crm" },
    data: { token },
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({ user: { email } });
});
