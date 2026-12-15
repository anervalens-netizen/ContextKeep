import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

function ledgerPath(dataDir: string, create: boolean) {
  const dir = path.join(dataDir, "memory-cost");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid ledger directory");
  return path.join(dir, "usage.sqlite");
}

// Explicit operator action. The service must never silently replenish a
// restored installation's budget. A partial initialization stays unusable.
export function initializeMemoryLedger(
  dataDir: string,
  month: string,
  committed: number,
) {
  if (
    month !== new Date().toISOString().slice(0, 7) ||
    !Number.isSafeInteger(committed) ||
    committed < 0
  )
    throw Error(
      "Confirm the current UTC month and all used and outstanding microdollars",
    );
  const file = ledgerPath(dataDir, true);
  closeSync(openSync(file, "wx", 0o600));
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma("synchronous = FULL");
    db.transaction(() => {
      db.exec(
        "CREATE TABLE costs (month TEXT PRIMARY KEY, held INTEGER NOT NULL CHECK(held>=0), used INTEGER NOT NULL CHECK(used>=0)) STRICT",
      );
      db.prepare("INSERT INTO costs(month, held, used) VALUES (?, 0, ?)").run(
        month,
        committed,
      );
      db.pragma("user_version = 1");
    })();
  } finally {
    db.close();
  }
}

export function openMemoryLedger(dataDir: string): Database.Database {
  const file = ledgerPath(dataDir, false);
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || !st.size) throw Error("Invalid ledger");
  const db = new Database(file, { timeout: 100, fileMustExist: true });
  try {
    if (
      db.pragma("user_version", { simple: true }) !== 1 ||
      !db.prepare("SELECT month FROM costs LIMIT 1").get()
    )
      throw Error("Uninitialized ledger");
    db.pragma("synchronous = FULL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
