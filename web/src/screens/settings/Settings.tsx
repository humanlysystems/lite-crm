import { useEffect } from "react";
import { Link, navigate } from "../../lib/router";
import type { Me } from "../../lib/types";
import { CurrenciesPane } from "./CurrenciesPane";
import { PeoplePane } from "./PeoplePane";
import { ProfilePane } from "./ProfilePane";
import { StagesPane } from "./StagesPane";

interface PaneLink {
  path: string;
  label: string;
  adminOnly: boolean;
}

// More panes (sites, keys, hooks, …) arrive with the plans that need them.
const PANES: PaneLink[] = [
  { path: "/settings/profile", label: "Your profile", adminOnly: false },
  { path: "/settings/currencies", label: "Currencies", adminOnly: true },
  { path: "/settings/stages", label: "Pipeline stages", adminOnly: true },
  { path: "/settings/people", label: "People", adminOnly: true },
];

export function Settings({ me, path }: { me: Me; path: string }) {
  const visible = PANES.filter((p) => !p.adminOnly || me.user.role === "admin");
  const pane = visible.find((p) => p.path === path);

  useEffect(() => {
    // /settings, or a pane this role can't open, goes to the first pane they can.
    if (!pane) navigate(visible[0]!.path, { replace: true });
  }, [pane, visible]);

  return (
    <>
      <div className="toolbar">
        <h2>Settings</h2>
      </div>
      <div className="content">
        <div className="settings">
          <nav aria-label="Settings">
            {visible.map((p) => (
              <Link key={p.path} to={p.path} aria-current={p.path === path ? "page" : undefined}>
                {p.label}
              </Link>
            ))}
          </nav>
          <div>
            {pane?.path === "/settings/profile" && <ProfilePane me={me} />}
            {pane?.path === "/settings/currencies" && <CurrenciesPane />}
            {pane?.path === "/settings/stages" && <StagesPane />}
            {pane?.path === "/settings/people" && <PeoplePane me={me} />}
          </div>
        </div>
      </div>
    </>
  );
}
