import { type ElementType, useCallback, useEffect, useRef, useState } from "react";

/**
 * One line of text that ends in "…" when it doesn't fit, with a styled tooltip carrying the full text on
 * hover or keyboard focus. The tooltip only exists while the text is actually cut off.
 * v3 differs: the mock lets the sidebar's company name run on (M:142, 701); on the owner's call a long name
 * is cut with "…" and shown whole in this tooltip.
 */
export function TruncatedText({ text, className, as: Tag = "div" }: { text: string; className?: string; as?: ElementType }) {
  const ref = useRef<HTMLElement | null>(null);
  const [cut, setCut] = useState(false);

  const measure = useCallback(() => {
    const el = ref.current;
    if (el) setCut(el.scrollWidth > el.clientWidth + 1);
  }, []);

  useEffect(() => {
    measure();
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, text]);

  return (
    <Tag className={`truncated${className ? ` ${className}` : ""}`} tabIndex={cut ? 0 : undefined}>
      <span ref={ref} className="truncated-text">
        {text}
      </span>
      {/* The visible text already holds the full name for screen readers, so the tooltip stays out of it. */}
      {cut && (
        <span className="tooltip" role="presentation" aria-hidden="true">
          {text}
        </span>
      )}
    </Tag>
  );
}
