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
  // The most the caller's calls in flight could still cost, held against its
  // budget until each settles. Zero for a caller that never had a budget.
  reserved: number;
}

export interface CallerSpend {
  name: string;
  spent_microdollars: number;
  budget_left_microdollars: number | null;
  reserved_microdollars: number;
}

// What one call holds against its caller's budget while it runs. Settled once,
// by charging what the call cost or by releasing it when there is nothing to
// charge; a second settle does nothing.
export interface Reservation {
  settle(micros: number | undefined): void;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation; micros: number }
  // left is what was free to reserve: the budget less what calls in flight hold.
  | { ok: false; left: number };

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
    const account = this.#account(caller);
    account.spent += micros;
    if (account.budgetLeft !== undefined) account.budgetLeft -= micros;
    this.#accounts.set(caller, account);
  }

  #account(caller: string): Account {
    return this.#accounts.get(caller) ?? { spent: 0, reserved: 0 };
  }

  spent(caller: string): number {
    return this.#accounts.get(caller)?.spent ?? 0;
  }

  // Whether a new call may start. Checked before anything goes upstream;
  // calls already running are not stopped.
  allows(caller: string, requireBudget: boolean): boolean {
    const account = this.#accounts.get(caller);
    if (account?.budgetLeft === undefined) return !requireBudget;
    return account.budgetLeft - account.reserved > 0;
  }

  // Holds a call's worst case against a caller's budget, so calls started
  // together cannot all spend what only one of them could. undefined is a
  // call with no bound on what it could cost: it holds everything left, so
  // it runs alone. A caller with no budget reserves nothing and always fits.
  reserve(caller: string, micros: number | undefined): ReserveResult {
    const account = this.#accounts.get(caller);
    if (account?.budgetLeft === undefined) return { ok: true, reservation: { settle: () => {} }, micros: 0 };
    const left = account.budgetLeft - account.reserved;
    const held = micros === undefined ? left : Math.max(0, Math.ceil(micros));
    if (left <= 0 || held > left) return { ok: false, left: Math.max(0, left) };
    account.reserved += held;
    let settled = false;
    const reservation: Reservation = {
      settle: (cost) => {
        if (settled) return;
        settled = true;
        // The account the hold was taken from, which forgetting the caller
        // may have replaced; a fresh one never held it.
        account.reserved = Math.max(0, account.reserved - held);
        if (cost !== undefined) this.charge(caller, cost);
      },
    };
    return { ok: true, reservation, micros: held };
  }

  hasBudget(caller: string): boolean {
    return this.#accounts.get(caller)?.budgetLeft !== undefined;
  }

  // Replaces what is left rather than adding to it: the reader that sets
  // budgets keeps the authoritative balance, and setting is idempotent where
  // adding would double on a retried request. null removes the budget.
  setBudget(caller: string, micros: number | null): CallerSpend {
    const account = this.#account(caller);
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
      reserved_microdollars: account?.reserved ?? 0,
    };
  }

  list(): CallerSpend[] {
    return [...this.#accounts.keys()].sort().map((name) => this.describe(name));
  }
}
