// What each named caller has spent since this process started, and the
// budget it has left, in integer micro-dollars. Held in memory only: a restart
// starts every caller at zero with no budget, and whoever reads spend is
// expected to notice that - by the boot id - rather than this file pretending
// to be a database.
interface Account {
  spent: number;
  // Undefined is no budget: the caller may spend without limit, unless the
  // gateway requires one.
  budgetLeft?: number;
}

export interface CallerSpend {
  name: string;
  spent_microdollars: number;
  budget_left_microdollars: number | null;
}

export class Ledger {
  // Fresh per process, so a reader polling spend can tell a restart, which
  // starts every count again at zero, from a minute with no spend.
  readonly bootId = crypto.randomUUID();
  readonly since = new Date().toISOString();
  readonly #accounts = new Map<string, Account>();

  // Charged after the fact, so a budget can go below zero: a call that was
  // allowed to start finishes, and what it cost is still owed.
  charge(caller: string, micros: number): void {
    if (!Number.isSafeInteger(micros) || micros <= 0) return;
    const account = this.#accounts.get(caller) ?? { spent: 0 };
    account.spent += micros;
    if (account.budgetLeft !== undefined) account.budgetLeft -= micros;
    this.#accounts.set(caller, account);
  }

  spent(caller: string): number {
    return this.#accounts.get(caller)?.spent ?? 0;
  }

  // Whether a new call may start. Checked before anything goes upstream;
  // calls already running are not stopped.
  allows(caller: string, requireBudget: boolean): boolean {
    const budget = this.#accounts.get(caller)?.budgetLeft;
    if (budget === undefined) return !requireBudget;
    return budget > 0;
  }

  hasBudget(caller: string): boolean {
    return this.#accounts.get(caller)?.budgetLeft !== undefined;
  }

  // Replaces what is left rather than adding to it: the reader that sets
  // budgets keeps the authoritative balance, and setting is idempotent where
  // adding would double on a retried request. null removes the budget.
  setBudget(caller: string, micros: number | null): CallerSpend {
    const account = this.#accounts.get(caller) ?? { spent: 0 };
    if (micros === null) delete account.budgetLeft;
    else account.budgetLeft = micros;
    this.#accounts.set(caller, account);
    return this.describe(caller);
  }

  forget(caller: string): boolean {
    return this.#accounts.delete(caller);
  }

  describe(caller: string): CallerSpend {
    const account = this.#accounts.get(caller);
    return {
      name: caller,
      spent_microdollars: account?.spent ?? 0,
      budget_left_microdollars: account?.budgetLeft ?? null,
    };
  }

  list(): CallerSpend[] {
    return [...this.#accounts.keys()].sort().map((name) => this.describe(name));
  }
}
