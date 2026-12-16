import { useEffect } from "react";

/**
 * Applies CSS to the page while the component is mounted, through a constructed style sheet. The app's CSP allows
 * no inline <style> elements or style attributes in markup (web/public/_headers); a sheet built through the CSSOM
 * isn't markup, so it applies.
 */
export function useStyleSheet(css: string): void {
  useEffect(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    };
  }, [css]);
}
