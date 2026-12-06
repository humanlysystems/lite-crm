// Every error line (`<p className="err">`) must reach screen readers: `role="alert"` when it appears with its
// error, or `aria-live` when it stays mounted and its text changes. Without either, a sighted person sees the
// error and a screen-reader user hears nothing. Run by `npm run typecheck`, so CI fails on a new silent one.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = new URL("../web/src", import.meta.url).pathname;

function* sourceFiles(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (path.endsWith(".tsx")) yield path;
  }
}

const silent = [];
for (const file of sourceFiles(root)) {
  const text = readFileSync(file, "utf8");
  // The opening tag of every <p> whose class list is exactly "err" (a span marking one import row is not an alert).
  for (const match of text.matchAll(/<p\b[^>]*className="err"[^>]*>/g)) {
    if (/role="alert"|aria-live=/.test(match[0])) continue;
    const line = text.slice(0, match.index).split("\n").length;
    silent.push(`${relative(process.cwd(), file)}:${line}`);
  }
}

if (silent.length) {
  console.error(`Error lines screen readers won't announce (add role="alert", or aria-live if it stays mounted):\n  ${silent.join("\n  ")}`);
  process.exit(1);
}
