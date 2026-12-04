import { type ReactNode, useEffect, useId, useRef } from "react";

interface SheetProps {
  open: boolean;
  title: string;
  sub?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}

/** Modal sheet on the native <dialog>: focus trap, Escape and backdrop come from the browser. */
export function Sheet({ open, title, sub, onClose, children }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog ref={ref} className="sheet" aria-labelledby={titleId} onClose={onClose}>
      {open && (
        <div className="sheet-body">
          <h2 id={titleId}>{title}</h2>
          {sub && <p className="sub">{sub}</p>}
          {children}
        </div>
      )}
    </dialog>
  );
}
