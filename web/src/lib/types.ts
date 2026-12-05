export type Role = "admin" | "manager" | "sales" | "accounts" | "viewer";

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", sales: "Sales", accounts: "Accounts", viewer: "Viewer" };

/** Who may create and change leads, contacts, companies, deals and tasks. Accounts and Viewers read them. */
export const canWriteCrm = (role: Role) => role === "admin" || role === "manager" || role === "sales";

/** Who may create, send and mark invoices paid (design §4). */
export const canWriteInvoices = (role: Role) => role !== "viewer";

/** Who manages tax rates, bank accounts, payment links, invoice templates and numbering. */
export const canManageBilling = (role: Role) => role === "admin" || role === "accounts";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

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
