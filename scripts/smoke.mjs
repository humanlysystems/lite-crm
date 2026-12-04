#!/usr/bin/env node
// Smoke test against a running Lite CRM: a real check over the network, not a mock.
//   node scripts/smoke.mjs https://lite-crm-staging.<you>.workers.dev
//   node scripts/smoke.mjs http://localhost:8787
// Read-only: only GET requests, no sign-in, nothing is written. Exits 1 if any check fails.

const origin = (process.argv[2] ?? "").replace(/\/$/, "");
if (!/^https?:\/\/[^/]+$/.test(origin)) {
  console.error("Usage: node scripts/smoke.mjs <origin>, such as https://crm.acme.example");
  process.exit(2);
}

let failures = 0;
const pass = (what) => console.log(`[ok] ${what}`);
const fail = (what) => {
  failures++;
  console.log(`[x]  ${what}`);
};

async function get(path) {
  const response = await fetch(origin + path, { redirect: "manual" });
  return { response, body: await response.text() };
}

async function check(path, expectations) {
  let result;
  try {
    result = await get(path);
  } catch (error) {
    return fail(`GET ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { response, body } = result;
  const problems = [];
  if (response.status !== expectations.status) problems.push(`status ${response.status}, expected ${expectations.status}`);
  const type = response.headers.get("content-type") ?? "";
  if (expectations.type && !type.includes(expectations.type)) problems.push(`content-type "${type}", expected ${expectations.type}`);
  for (const text of expectations.contains ?? []) if (!body.includes(text)) problems.push(`body lacks ${JSON.stringify(text)}`);
  for (const [name, value] of Object.entries(expectations.headers ?? {})) {
    if (!(response.headers.get(name) ?? "").includes(value)) problems.push(`header ${name} lacks "${value}"`);
  }
  if (problems.length) fail(`GET ${path}: ${problems.join("; ")}`);
  else pass(`GET ${path} -> ${response.status}`);
}

await check("/api/health", { status: 200, type: "application/json", contains: ['"ok":true'] });
await check("/", {
  status: 200,
  type: "text/html",
  contains: ['<div id="root">'],
  headers: { "content-security-policy": "frame-ancestors 'none'", "x-content-type-options": "nosniff" },
});
// A deep link is served the app, which routes it in the browser.
await check("/leads", { status: 200, type: "text/html", contains: ['<div id="root">'] });
await check("/privacy", { status: 200, type: "text/html", contains: ["Privacy"], headers: { "x-content-type-options": "nosniff" } });
await check("/terms", { status: 200, type: "text/html", contains: ["Terms"] });
await check("/api/me", { status: 401, type: "application/json", contains: ['"error"'] });
await check("/api/no-such-route", { status: 404, type: "application/json", contains: ['"error"'] });
// Without a form id the script answers 404 with a console warning, still as JavaScript, so a broken embed
// code fails quietly on the customer's site instead of throwing.
await check("/embed.js", { status: 404, type: "javascript", contains: ["Lite CRM"] });

if (failures) {
  console.error(`${failures} smoke check(s) failed against ${origin}.`);
  process.exit(1);
}
console.log(`All smoke checks passed against ${origin}.`);
