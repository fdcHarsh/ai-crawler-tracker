// Enough of D1 for the tests, on Node's built-in SQLite.

import { DatabaseSync } from "node:sqlite";

export function sqliteD1(): { d1: D1Database; db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  const total = () => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    // Like D1 (miniflare's D1DatabaseObject), `changes` is the difference in
    // total_changes(), so rows written by triggers count.
    run: async () => {
      const before = total();
      if (/\bRETURNING\b/i.test(sql)) {
        const results = db.prepare(sql).all(...(params as never[]));
        return { results, success: true, meta: { changes: total() - before, last_row_id: 0 } };
      }
      const result = db.prepare(sql).run(...(params as never[]));
      return { results: [], success: true, meta: { changes: total() - before, last_row_id: Number(result.lastInsertRowid) } };
    },
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])), success: true }),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
  });
  // D1 runs one batch at a time; so does this.
  let queue: Promise<unknown> = Promise.resolve();
  const batch = (statements: { run: () => Promise<unknown> }[]) => {
    const next = queue.then(() => runBatch(statements));
    queue = next.catch(() => undefined);
    return next;
  };
  const runBatch = async (statements: { run: () => Promise<unknown> }[]) => {
    db.exec("BEGIN");
    try {
      const results = [];
      for (const s of statements) results.push(await s.run());
      db.exec("COMMIT");
      return results;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return { d1: { prepare: (sql: string) => statement(sql), batch } as unknown as D1Database, db };
}
