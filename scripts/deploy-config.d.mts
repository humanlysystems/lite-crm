// Types for scripts/deploy-config.mjs, which stays plain JavaScript so Node runs it without a build step.

export type DeployTarget = "staging" | "production";

export interface ResourceNames {
  worker: string;
  database: string;
  bucket: string;
  queue: string;
  deadLetterQueue: string;
}

export interface DeploySettings {
  origin: string;
  rpId: string;
  mailFrom: string;
  turnstileSiteKey: string;
  securityEmail: string;
  route: string | null;
}

export const DEPLOY_TARGETS: DeployTarget[];
export const D1_PLACEHOLDER_ID: string;
export const STAGING_RATE_LIMIT_NAMESPACE_OFFSET: number;
export function resourceNames(target: string): ResourceNames;
export function stripJsonComments(text: string): string;
export function parseEnvFile(text: string): Record<string, string>;
export function deploySettings(target: string, env: Record<string, string | undefined>): DeploySettings;
export function generateConfig(baseConfigText: string, target: string, databaseId: string, settings: DeploySettings): string;

export type Placement =
  | { kind: "workers_dev"; worker: string; accountSubdomain: string }
  | { kind: "subdomain"; zone: string; label: string }
  | { kind: "apex"; zone: string };
export function isHostLabel(label: string): boolean;
export function placementOrigin(placement: Placement): { origin: string; route: string | null };
export function updateEnvFile(text: string, values: Record<string, string | undefined>): string;
export function firstSignInEmail(input: { appName: string; origin: string; link: string; hours: number }): { subject: string; text: string };
export function plainTextMime(input: { fromName: string; from: string; to: string; subject: string; text: string; date?: Date }): string;

export const LOCAL_APP_ORIGIN: string;
export function isPlaceholderAddress(address: string): boolean;
export function isButtonBuild(env: Record<string, string | undefined>, args: string[]): boolean;
export function buttonSettings(vars: Record<string, string | undefined>, workersDevOrigin: string | null, isAdminEmail: (address: string) => boolean): { settings: DeploySettings; adminEmail: string };
export function buttonConfig(baseConfigText: string, settings: DeploySettings): string;
export function configVars(baseConfigText: string): Record<string, string>;
export function configNames(baseConfigText: string): { worker: string; bucket: string | null };
export function turnstileProbeVerdict(status: number, body: unknown): "refuses-dummy" | "test-secret" | "missing-secret" | "unknown";
