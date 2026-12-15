import { Hono } from "hono";
import { handleError, handleNotFound } from "./lib/errors";
import { csrfGuard } from "./middleware/csrf";
import { requestId } from "./middleware/request-id";
import { securityHeaders } from "./middleware/security-headers";
import { emailRoutes } from "./routes/emails";
import { emailTemplateRoutes } from "./routes/email-templates";
import { emailSyncRoutes } from "./routes/email-sync";
import { activityRoutes } from "./routes/activities";
import { authRoutes, meRoutes } from "./routes/auth";
import { companyRoutes } from "./routes/companies";
import { contactRoutes } from "./routes/contacts";
import { dealRoutes } from "./routes/deals";
import { directoryRoutes } from "./routes/directory";
import { embedRoutes } from "./intake/embed";
import { formRoutes } from "./intake/form-route";
import { v1Routes } from "./intake/v1-routes";
import { recordApiRoutes } from "./api/records";
import { intakeAdminRoutes } from "./routes/intake-admin";
import { webhookRoutes } from "./routes/webhooks";
import { taskRoutes } from "./routes/tasks";
import { exportRoutes, importRoutes } from "./routes/io";
import { reportRoutes } from "./routes/reports";
import { auditRoutes } from "./routes/audit";
import { billingRoutes } from "./routes/billing";
import { invoiceRoutes } from "./routes/invoices";
import { invoiceViewRoutes, stripeWebhookRoutes } from "./routes/invoice-view";
import { approvalRoutes } from "./routes/approvals";
import { customFieldRoutes } from "./routes/custom-fields";
import { bulkRoutes } from "./routes/bulk";
import { viewRoutes } from "./routes/views";
import { privacyRoutes } from "./routes/privacy";
import { backupRoutes } from "./routes/backups";
import { productRoutes } from "./routes/products";
import { pauseWritesDuringRestore } from "./backups/read-only";
import { docTemplateRoutes } from "./routes/doc-templates";
import { documentRoutes } from "./routes/documents";
import { signingRoutes, verifyRoutes } from "./routes/signing";
import { leadRoutes } from "./routes/leads";
import { searchRoutes } from "./routes/search";
import { healthRoutes } from "./routes/health";
import { legalRoutes } from "./routes/legal";
import { passkeyManageRoutes, passkeySignInRoutes } from "./routes/passkeys";
import { publicConfigRoutes } from "./routes/public-config";
import { settingsRoutes } from "./routes/settings";
import { closeReasonRoutes, stageRoutes } from "./routes/stages";
import { userRoutes } from "./routes/users";
import type { AppEnv } from "./types";

export const app = new Hono<AppEnv>();

// First, so its after-next() step runs last and sees every response, error and 404 answers included.
app.use("*", securityHeaders);
app.use("*", requestId);
app.onError(handleError);
app.notFound(handleNotFound);
app.use("/api/*", csrfGuard);
app.use("/api/*", pauseWritesDuringRestore);
app.use("/v1/*", pauseWritesDuringRestore);
// Signing, invoice payment and Stripe events change records too; a restore would undo them. Stripe sends a refused
// event again later, and a signer sees the same message.
app.use("/s/*", pauseWritesDuringRestore);
app.use("/i/*", pauseWritesDuringRestore);
app.use("/hooks/*", pauseWritesDuringRestore);

app.route("/api/health", healthRoutes);
app.route("/api/auth/passkey", passkeySignInRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/users", userRoutes);
app.route("/api/passkeys", passkeyManageRoutes);
app.route("/api/public-config", publicConfigRoutes);
app.route("/api/settings", settingsRoutes);
app.route("/api/directory", directoryRoutes);
app.route("/api/companies", companyRoutes);
app.route("/api/contacts", contactRoutes);
app.route("/api/leads", leadRoutes);
app.route("/api/deals", dealRoutes);
app.route("/api/stages", stageRoutes);
app.route("/api/close-reasons", closeReasonRoutes);
app.route("/api/custom-fields", customFieldRoutes);
app.route("/api/views", viewRoutes);
app.route("/api/bulk", bulkRoutes);
app.route("/api/activities", activityRoutes);
app.route("/api/emails", emailRoutes);
app.route("/api/email-templates", emailTemplateRoutes);
app.route("/api/email-sync", emailSyncRoutes);
app.route("/api/tasks", taskRoutes);
app.route("/api/import", importRoutes);
app.route("/api/export", exportRoutes);
app.route("/api/privacy", privacyRoutes);
app.route("/api/backups", backupRoutes);
app.route("/api/reports", reportRoutes);
app.route("/api/audit", auditRoutes);
app.route("/api/billing", billingRoutes);
app.route("/api/products", productRoutes);
app.route("/api/invoices", invoiceRoutes);
app.route("/api/approvals", approvalRoutes);
app.route("/api/doc-templates", docTemplateRoutes);
app.route("/api/documents", documentRoutes);
app.route("/api/search", searchRoutes);
app.route("/api/intake", intakeAdminRoutes);
app.route("/api/webhooks", webhookRoutes);
app.route("/", legalRoutes);
// Public intake (design §5): never a session, never the CSRF guard. Each route has its own checks.
app.route("/f", formRoutes);
app.route("/", embedRoutes);
app.route("/v1", v1Routes);
// Records API (docs/api.md): keys only, no session; POST /v1/leads above stays lead intake.
app.route("/v1", recordApiRoutes);
// Public invoice view by token (design §7): no session.
app.route("/i", invoiceViewRoutes);
// Payment provider webhooks: signed by the provider, never a session or the CSRF guard.
app.route("/hooks", stripeWebhookRoutes);
// The signer's pages and the public hash check (design §8): no session; each signer link is its own key.
app.route("/s", signingRoutes);
app.route("/verify", verifyRoutes);
