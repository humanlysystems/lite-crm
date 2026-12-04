// Runs npm and wrangler without a shell, the same way on macOS, Linux and Windows.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const IS_WINDOWS = process.platform === "win32";
const WRANGLER_BIN = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");

/**
 * wrangler through node itself, not `npx`: no shell, and on Windows no .cmd shim (Node refuses to spawn
 * those without a shell). `input` goes to stdin, which is how secrets reach `wrangler secret put`.
 */
export function wrangler(args, { input, capture = false, interactive = false } = {}) {
  if (!existsSync(WRANGLER_BIN)) throw new Error("wrangler is not installed. Run: npm ci");
  const result = spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    input,
    encoding: "utf8",
    stdio: interactive ? "inherit" : [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "inherit", capture ? "pipe" : "inherit"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    maxBuffer: 32 * 1024 * 1024,
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Like wrangler(), but a failure stops the deploy with what wrangler said. */
export function wranglerOrFail(args, what, options = {}) {
  const result = wrangler(args, { capture: true, ...options });
  if (!result.ok) throw new Error(`${what} failed:\n${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

/**
 * npm with fixed arguments only. Windows ships npm as npm.cmd, which Node spawns only through a shell; the
 * arguments are constants from this script, so the shell sees nothing a person typed.
 */
export function npm(args) {
  const result = spawnSync(IS_WINDOWS ? "npm.cmd" : "npm", args, { stdio: "inherit", shell: IS_WINDOWS });
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} failed.`);
}
