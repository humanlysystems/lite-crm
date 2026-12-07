import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";

/**
 * Keeps a wide chart, the calendar or a table readable on a phone: below 760px its content keeps at least
 * `minWidth` and the box scrolls sideways. On wider screens nothing overflows and this changes nothing.
 * While it does overflow it is a focusable, labelled region, so the keyboard can scroll it too. `startAtEnd`
 * opens a time chart scrolled to its newest end, where today is.
 */
export function SideScroll({ label, minWidth = 0, startAtEnd = false, children }: { label: string; minWidth?: number; startAtEnd?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const measure = () => {
    const box = ref.current;
    if (box) setOverflows(box.scrollWidth > box.clientWidth + 1);
  };
  // New content (another period, longer names) can overflow without the box changing size: measure every render.
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    if (startAtEnd) box.scrollLeft = box.scrollWidth;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [startAtEnd]);
  return (
    <div
      ref={ref}
      className="side-scroll"
      style={{ "--side-min": `${minWidth}px` } as CSSProperties}
      {...(overflows ? { tabIndex: 0, role: "region", "aria-label": label } : {})}
    >
      {children}
    </div>
  );
}
