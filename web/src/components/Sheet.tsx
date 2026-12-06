import { type MouseEvent, type PointerEvent, type ReactNode, useEffect, useId, useRef } from "react";

interface SheetProps {
  open: boolean;
  title: string;
  sub?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** The mock's wide sheet (900px), for a full-size invoice preview. */
  wide?: boolean;
}

/**
 * Modal sheet on the native <dialog>: focus trap and Escape come from the browser. A native dialog does not close
 * on a backdrop click and has no close control of its own, so both are added here: every sheet can be left with
 * the mouse, whether or not its content has a Cancel or Done button.
 */
export function Sheet({ open, title, sub, onClose, children, wide }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // A press that starts inside the sheet and ends on the backdrop (selecting text, say) must not close it.
  const pressStartedOnBackdrop = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // The sheet body fills the dialog, so a target of the dialog itself means the backdrop.
  const onPointerDown = (e: PointerEvent<HTMLDialogElement>) => {
    pressStartedOnBackdrop.current = e.target === e.currentTarget;
  };
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget && pressStartedOnBackdrop.current) ref.current?.close();
    pressStartedOnBackdrop.current = false;
  };

  return (
    <dialog ref={ref} className={wide ? "sheet wide" : "sheet"}aria-labelledby={titleId} onClose={onClose} onPointerDown={onPointerDown} onClick={onClick}>
      {open && (
        <div className="sheet-body">
          {/* Says "Esc" where there is a keyboard to press it on, "Close" on touch screens. */}
          <button className="sheet-close" type="button" aria-label="Close" onClick={() => ref.current?.close()}>
            <span className="on-keyboard">Esc</span>
            <span className="on-touch">Close</span>
          </button>
          <h2 id={titleId}>{title}</h2>
          {sub && <p className="sub">{sub}</p>}
          {children}
        </div>
      )}
    </dialog>
  );
}
