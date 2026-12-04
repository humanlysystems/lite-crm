// Questions in the terminal. Only used when stdin is a terminal; a CI run reads deploy.<target>.env instead.
import { createInterface } from "node:readline/promises";

export const canAsk = () => Boolean(process.stdin.isTTY);

let readline = null;
function lines() {
  readline ??= createInterface({ input: process.stdin, output: process.stdout });
  return readline;
}

export function closeQuestions() {
  readline?.close();
  readline = null;
}

/** A free-text answer; Enter takes the default shown in brackets. */
export async function ask(question, fallback = "") {
  const shown = fallback ? ` [${fallback}]` : "";
  const answer = (await lines().question(`${question}${shown}: `)).trim();
  return answer || fallback;
}

/** Asks until `valid` accepts the answer. `valid` returns an error message, or "" when the answer is fine. */
export async function askUntil(question, valid, fallback = "") {
  for (;;) {
    const answer = await ask(question, fallback);
    const problem = valid(answer);
    if (!problem) return answer;
    console.log(`    ${problem}`);
  }
}

/** A numbered list; returns the index picked. The first choice is the default. */
export async function choose(question, choices) {
  console.log(`\n${question}`);
  choices.forEach((choice, i) => console.log(`  ${i + 1}) ${choice}`));
  const picked = await askUntil("Choose a number", (a) => (/^\d+$/.test(a) && Number(a) >= 1 && Number(a) <= choices.length ? "" : `Type 1 to ${choices.length}.`), "1");
  return Number(picked) - 1;
}

export async function confirm(question) {
  return /^y(es)?$/i.test(await ask(`${question} (y/N)`));
}

/** A secret: what is typed is not echoed. */
export async function askSecret(question) {
  const rl = lines();
  const output = rl.output ?? process.stdout;
  process.stdout.write(`${question}: `);
  // readline echoes through _writeToOutput; swallowing it hides the typing without raw-mode handling.
  const original = rl._writeToOutput;
  rl._writeToOutput = () => {};
  try {
    return (await rl.question("")).trim();
  } finally {
    rl._writeToOutput = original;
    output.write("\n");
  }
}
