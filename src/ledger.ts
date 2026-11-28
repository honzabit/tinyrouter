// What each named caller has spent since this process started, in integer
// micro-dollars. Held in memory only: a restart starts every caller at zero,
// and whoever reads spend is expected to notice that (the admin API reports a
// boot id for it) rather than this file pretending to be a database.
export class Ledger {
  readonly #spent = new Map<string, number>();

  charge(caller: string, micros: number): void {
    if (!Number.isSafeInteger(micros) || micros <= 0) return;
    this.#spent.set(caller, (this.#spent.get(caller) ?? 0) + micros);
  }

  spent(caller: string): number {
    return this.#spent.get(caller) ?? 0;
  }
}
