import path from "node:path";
import { initializeMemoryLedger } from "../services/memory-ledger.js";

const args = process.argv.slice(2);
const [dataDir, month, amount] = args;
if (
  args.length !== 3 ||
  !dataDir ||
  !path.isAbsolute(dataDir) ||
  !month ||
  !amount ||
  !/^\d+$/.test(amount)
) {
  console.error(
    "Usage: init-memory-ledger <absolute-data-dir> <current-UTC-YYYY-MM> <used-plus-held-micro-USD>",
  );
  process.exit(64);
}
initializeMemoryLedger(dataDir, month, Number(amount));
console.log("Memory ledger initialized for " + month);
