import type { ReactNode } from "react";

// The mock's snippet colouring (M:1321-1327): markup in blue (`.k`), quoted strings in green (`.s`), the rest
// plain. A small tokenizer over the code we generate ourselves, rendered as React text: nothing is parsed as HTML.

/** Tags and their brackets (`<form`, `>`, `</form>`, `<!-- … -->`) and quoted strings, in source order. */
const TOKEN = /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w-]*|\/?>|"[^"\n]*"|'[^'\n]*'/g;

export function SnippetCode({ code }: { code: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of code.matchAll(TOKEN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(code.slice(last, start));
    const token = match[0];
    const isString = token.startsWith('"') || token.startsWith("'");
    parts.push(
      <span key={start} className={isString ? "s" : "k"}>
        {token}
      </span>,
    );
    last = start + token.length;
  }
  if (last < code.length) parts.push(code.slice(last));
  return <>{parts}</>;
}
