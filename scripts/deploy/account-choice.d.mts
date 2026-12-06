export function accountChoice(accounts: { id: string; name: string }[], envAccountId: string | undefined, canAsk: boolean): { id: string } | { ask: true };
