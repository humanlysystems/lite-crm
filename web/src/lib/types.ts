export type Role = "admin" | "manager" | "sales" | "accounts" | "viewer";

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", sales: "Sales", accounts: "Accounts", viewer: "Viewer" };

/** Roles held on top of the main one; Admin is never an extra and Viewer adds nothing. */
export const EXTRA_ROLES = ["manager", "sales", "accounts"] as const;
export type ExtraRole = (typeof EXTRA_ROLES)[number];

/** A person may do what any of their roles allows (server: src/auth/roles.ts). */
export const hasAnyRole = (user: { roles: readonly Role[] }, ...allowed: Role[]) => user.roles.some((r) => allowed.includes(r));

/** "Sales + Accounts": the main role first. */
export const rolesLabel = (roles: readonly Role[]) => roles.map((r) => ROLE_LABEL[r]).join(" + ");

/** Who may create and change leads, contacts, companies, deals and tasks. Accounts and Viewers read them. */
export const canWriteCrm = (user: { roles: readonly Role[] }) => hasAnyRole(user, "admin", "manager", "sales");

/** Who may create, send and mark invoices paid (design §4). */
export const canWriteInvoices = (user: { roles: readonly Role[] }) => hasAnyRole(user, "admin", "manager", "sales", "accounts");

/** Who manages tax rates, bank accounts, payment links, invoice templates and numbering. */
export const canManageBilling = (user: { roles: readonly Role[] }) => hasAnyRole(user, "admin", "accounts");

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  /** Main role. */
  role: Role;
  /** Main role plus extra roles. */
  roles: Role[];
}

/**
 * Applies a change to the signed-in person's shared `me` (App's session), after the server saved it, so every
 * screen that reads `me` (the sidebar's name, a Settings tab opened again) shows the saved value.
 */
export type MeChange = (change: (me: Me) => Me) => void;

export interface Me {
  user: SessionUser;
  company: { name: string | null };
  currencies: { enabled: string[]; default: string };
  /** The person's own pick, or the org default when they haven't picked or their pick was turned off. */
  viewCurrency: string;
  ownViewCurrency: string | null;
  notifyEmail: boolean;
  /** Granted by an Admin on top of the role (design §4). */
  permissions: { approveInvoices: boolean; approveDocuments: boolean; applySeal: boolean };
  /** The organisation requires a passkey for this person and they have none yet: only adding one is allowed. */
  mustAddPasskey: boolean;
  /** The Admin's idle limit (Settings › Security): the app hides an idle screen after this long. */
  sessionIdleMinutes: number;
}
