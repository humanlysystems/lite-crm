import type { ReactNode } from "react";

export function EmptyView({ title, children }: { title: string; children: ReactNode }) {
  return (
    <>
      <div className="toolbar">
        <h2>{title}</h2>
      </div>
      <div className="content">
        <div className="empty">{children}</div>
      </div>
    </>
  );
}
