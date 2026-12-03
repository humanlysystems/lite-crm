import type { Context } from "hono";
import type { z } from "zod";
import type { AppEnv } from "../types";
import { AppError } from "./errors";

/** Reads a JSON body and validates it. Any failure is a 400 with a generic message. */
export async function parseJson<T extends z.ZodType>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  const raw: unknown = await c.req.json().catch(() => undefined);
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AppError(400, "invalid_input", "Some fields are missing or not valid.");
  }
  return result.data;
}
