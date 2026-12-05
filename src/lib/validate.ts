import type { Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../types";
import { DEFAULT_JSON_BODY_BYTES, readTextCapped } from "./body";
import { AppError } from "./errors";

/**
 * Reads a JSON body of at most `maxBytes` (413 past it) and validates it. Any other failure is a 400 with a
 * generic message. Routes whose schema allows more than 64 KB pass their own, explicit cap.
 */
export async function parseJson<T extends z.ZodType>(c: Context<AppEnv>, schema: T, maxBytes = DEFAULT_JSON_BODY_BYTES): Promise<z.infer<T>> {
  const text = await readTextCapped(c.req.raw, maxBytes);
  const raw = parseJsonOrUndefined(text);
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AppError(400, "invalid_input", "Some fields are missing or not valid.");
  }
  return result.data;
}

function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A byte cap for a JSON body whose largest string field holds `maxChars` UTF-16 units. JSON escaping
 * (\uXXXX for control characters) can take up to 6 bytes per unit, plus headroom for the other fields.
 */
export function jsonCapForText(maxChars: number): number {
  return maxChars * 6 + DEFAULT_JSON_BODY_BYTES;
}
