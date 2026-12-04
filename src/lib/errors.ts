import type { Context, ErrorHandler, NotFoundHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv } from "../types";

/** An expected failure with a stable machine code and a message safe to show users. */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function envelope(c: Context<AppEnv>, code: string, message: string) {
  return { error: { code, message, requestId: c.get("requestId") ?? "unknown" } };
}

export const handleError: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof AppError) {
    return c.json(envelope(c, err.code, err.message), err.status);
  }
  // Log the real cause for operators; never echo it to the client (it may contain SQL or secrets).
  console.error(
    JSON.stringify({ level: "error", requestId: c.get("requestId"), message: err instanceof Error ? err.message : String(err) }),
  );
  return c.json(envelope(c, "internal", "Something went wrong. Try again."), 500);
};

export const handleNotFound: NotFoundHandler<AppEnv> = (c) => c.json(envelope(c, "not_found", "Not found."), 404);
