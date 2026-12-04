import { beforeEach, vi } from "vitest";
import { stubTurnstile } from "../helpers";

// Every test starts with a passing bot check; tests about failures call stubTurnstile(false).
beforeEach(() => {
  vi.restoreAllMocks();
  stubTurnstile(true);
});
