import type { ReactNode } from "react";

/** A page with nothing to show yet: the mock's v-empty, one muted line centred under the toolbar. */
export function EmptyView({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <div className="toolbar">
        <h2>{title}</h2>
      </div>
      <div className="content empty-view">
        <p className="muted">{children}</p>
      </div>
    </>
  );
}
