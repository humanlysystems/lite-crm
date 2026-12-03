import { Hono } from "hono";
import { requestId } from "./middleware/request-id";
import { healthRoutes } from "./routes/health";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

app.use("*", requestId);
app.route("/api/health", healthRoutes);
