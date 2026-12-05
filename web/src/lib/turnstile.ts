interface TurnstileApi {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  execute(container: HTMLElement): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptLoad: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptLoad ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("bot_check")));
    script.onerror = () => {
      scriptLoad = null; // allow a retry on the next attempt
      reject(new Error("bot_check"));
    };
    document.head.appendChild(script);
  });
  return scriptLoad;
}

/**
 * The sign-in screen's Turnstile widget (managed mode, rendered interaction-only, so usually invisible). A token works once, so each call to token() runs a fresh check.
 * appearance "interaction-only": nothing shows unless Turnstile needs the person to confirm; then it appears in the container.
 */
export class BotCheck {
  private widgetId: string | null = null;
  private waiting: { resolve: (token: string) => void; reject: (error: Error) => void } | null = null;

  constructor(
    private readonly container: HTMLElement,
    private readonly siteKey: string,
  ) {}

  async token(): Promise<string> {
    const turnstile = await loadTurnstile();
    return new Promise<string>((resolve, reject) => {
      this.waiting = { resolve, reject };
      if (this.widgetId === null) {
        this.widgetId = turnstile.render(this.container, {
          sitekey: this.siteKey,
          execution: "execute",
          appearance: "interaction-only",
          callback: (token: string) => this.settle(token),
          "error-callback": () => this.fail(),
        });
      } else {
        turnstile.reset(this.widgetId);
      }
      turnstile.execute(this.container);
    });
  }

  dispose(): void {
    if (this.widgetId !== null) window.turnstile?.remove(this.widgetId);
    this.widgetId = null;
    this.fail();
  }

  private settle(token: string) {
    this.waiting?.resolve(token);
    this.waiting = null;
  }

  private fail() {
    this.waiting?.reject(new Error("bot_check"));
    this.waiting = null;
  }
}
