import { Hono } from "hono";
import { handleError, handleNotFound } from "./lib/errors";
import { csrfGuard } from "./middleware/csrf";
import { requestId } from "./middleware/request-id";
import { authRoutes, meRoutes } from "./routes/auth";
import { healthRoutes } from "./routes/health";
import { legalRoutes } from "./routes/legal";
import { passkeyManageRoutes, passkeySignInRoutes } from "./routes/passkeys";
import { publicConfigRoutes } from "./routes/public-config";
import { settingsRoutes } from "./routes/settings";
import { userRoutes } from "./routes/users";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

app.use("*", requestId);
app.onError(handleError);
app.notFound(handleNotFound);
app.use("/api/*", csrfGuard);

app.route("/api/health", healthRoutes);
app.route("/api/auth/passkey", passkeySignInRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/users", userRoutes);
app.route("/api/passkeys", passkeyManageRoutes);
app.route("/api/public-config", publicConfigRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/", legalRoutes);
