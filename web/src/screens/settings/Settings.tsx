import type { Me } from "../../lib/types";
import { EmptyView } from "../EmptyView";

export function Settings(_props: { me: Me; path: string }) {
  return <EmptyView title="Settings">Settings arrive in the next step.</EmptyView>;
}
