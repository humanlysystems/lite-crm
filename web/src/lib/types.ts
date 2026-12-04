export type Role = "admin" | "manager" | "sales" | "viewer";

export const ROLE_LABEL: Record<Role, string> = { admin: "Admin", manager: "Manager", sales: "Sales", viewer: "Viewer" };

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface Me {
  user: SessionUser;
  company: { name: string | null };
}
