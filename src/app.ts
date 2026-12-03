import { Hono } from "hono";
import { handleError, handleNotFound } from "./lib/errors";
import { requestId } from "./middleware/request-id";
import { healthRoutes } from "./routes/health";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

app.use("*", requestId);
app.onError(handleError);
app.notFound(handleNotFound);

app.route("/api/health", healthRoutes);
