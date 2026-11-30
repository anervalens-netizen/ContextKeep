#!/usr/bin/env node
/**
 * Pure source fixture execution in a fresh restricted VM realm.
 * This is a best-effort effect guard, not a hostile-code security sandbox.
 */
import {readFileSync, lstatSync, realpathSync} from "node:fs";
import {join, resolve} from "node:path";
import {stripTypeScriptTypes} from "node:module";
import vm from "node:vm";

const FILES = ["context-selection.ts", "context-packing.ts", "context-budget.ts",
               "evidence-read-defaults.ts", "errors.ts"];
const OPERATIONS = {
  mandatoryContextQuota: ["context-selection.ts", 1],
  selectContextRows: ["context-selection.ts", 1],
  summarizeContextSection: ["context-packing.ts", 1],
  compactContextRecord: ["context-packing.ts", 2],
  compactLatestCheckpoint: ["context-packing.ts", 1],
  fitWorkContext: ["context-budget.ts", 2],
};
const MAX = 2 * 1024 * 1024;
const own = (value, key) => Object.hasOwn(value, key);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
function fail() { throw new Error("invalid_fixture_or_execution"); }
function strict(value) {
  if (value === null || ["string", "boolean"].includes(typeof value)) return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) { for (const item of value) strict(item); return; }
  if (plain(value)) { for (const item of Object.values(value)) strict(item); return; }
  fail();
}
function bounded(path) {
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail();
  if (lstatSync(path).size > MAX) fail();
  const value = readFileSync(path, "utf8");
  if (Buffer.byteLength(value) > MAX) fail();
  return value;
}
function checks(operation, args, actual) {
  // Compute properties outside the implementation realm and against ORIGINAL
  // inputs. Candidate-returned claims, rewritten source rows and check flags
  // cannot establish their own correctness.
  if (!plain(actual) || !own(actual, "result")) return {};
  const result = actual.result;
  const out = {};
  if (operation === "selectContextRows") {
    const input = args[0];
    const source = [...input.mandatoryRows, ...input.relevantRows];
    out.uniqueIds = new Set(result.map(row => row.id)).size === result.length;
    out.withinLimit = result.length <= Math.max(1, input.limit);
    out.sourceRowsPreserved = result.every(row =>
      source.some(original => JSON.stringify(original) === JSON.stringify(row)));
  }
  if (operation === "fitWorkContext") {
    const payload = args[0];
    out.budgetFits = args[1] === null || JSON.stringify(result).length <= args[1];
    out.provenancePreserved = true;
    out.sectionAccounting = true;
    out.omissionsVisible = true;
    const names = ["goals", "actions", "constraints", "openQuestions", "facts",
      "currentState", "recentWork", "workingMemory", "recentHandoffs"];
    for (const name of names) {
      const source = payload[name];
      const section = result[name];
      if (!plain(source) || !Array.isArray(source.items)) continue;
      const total = typeof source.total === "number" ? source.total : source.items.length;
      if (!plain(section) || !Array.isArray(section.items)) {
        if (total > 0) out.omissionsVisible &&= result.truncated === true;
        continue;
      }
      out.sectionAccounting &&= section.total === total &&
        section.returned === section.items.length &&
        section.omitted === Math.max(0, total - section.items.length);
      if (total > section.items.length) out.omissionsVisible &&= section.truncated === true;
      for (const item of section.items) {
        const original = source.items.find(row => row.recordId === item.recordId);
        out.provenancePreserved &&= Boolean(original) &&
          ["recordId", "revision", "status", "provenance"].every(key =>
            own(item, key) === own(original, key) && item[key] === original[key]);
      }
    }
    if (plain(payload.resumeCapsule) && plain(result.resumeCapsule)) {
      out.provenancePreserved &&=
        result.resumeCapsule.state === payload.resumeCapsule.state &&
        result.resumeCapsule.stateProvenance === payload.resumeCapsule.stateProvenance;
    }
  }
  return out;
}

async function main() {
  const index = process.argv.indexOf("--implementation-root");
  if (index < 0 || !process.argv[index + 1]) fail();
  const root = realpathSync(resolve(process.argv[index + 1]));
  const raw = readFileSync(0);
  if (raw.length > MAX) fail();
  const input = JSON.parse(raw.toString("utf8"));
  strict(input);
  if (!plain(input) || input.schemaVersion !== 1 || !Array.isArray(input.cases) ||
      input.cases.length < 1 || input.cases.length > 500) fail();
  const ids = new Set();
  for (const entry of input.cases) {
    if (!plain(entry) || Object.keys(entry).sort().join() !== "args,id,operation" ||
        typeof entry.id !== "string" || !/^[a-z][a-z0-9_.-]{0,79}$/.test(entry.id) ||
        ids.has(entry.id) || !own(OPERATIONS, entry.operation) ||
        !Array.isArray(entry.args) || entry.args.length !== OPERATIONS[entry.operation][1]) fail();
    ids.add(entry.id);
  }
  let denied = false;
  const context = vm.createContext(Object.create(null), {
    codeGeneration: {strings: false, wasm: false},
  });
  vm.runInContext(
    "globalThis.structuredClone = value => JSON.parse(JSON.stringify(value));",
    context, {timeout: 1000});
  const modules = new Map();
  for (const name of FILES) {
    const path = join(root, name);
    if (realpathSync(path) !== path) fail();
    const source = bounded(path);
    const code = stripTypeScriptTypes(source, {mode: "transform", sourceMap: false});
    const mod = new vm.SourceTextModule(code, {
      context, identifier: name,
      importModuleDynamically() { denied = true; fail(); },
    });
    modules.set(name, mod);
  }
  const link = specifier => {
    const allowed = {
      "./context-packing.js": "context-packing.ts",
      "./evidence-read-defaults.js": "evidence-read-defaults.ts",
      "../lib/errors.js": "errors.ts",
    };
    if (!own(allowed, specifier)) { denied = true; fail(); }
    return modules.get(allowed[specifier]);
  };
  for (const mod of modules.values()) if (mod.status === "unlinked") await mod.link(link);
  for (const mod of modules.values()) if (mod.status === "linked") await mod.evaluate({timeout: 1000});
  const output = [];
  for (const entry of input.cases) {
    const [name] = OPERATIONS[entry.operation];
    const mod = modules.get(name);
    context.__invoke = mod.namespace[entry.operation];
    context.__argsJson = JSON.stringify(entry.args);
    // Parse inside the realm. Never pass caller functions or host data objects.
    const script = new vm.Script(`
      (() => {
        const args = JSON.parse(__argsJson);
        if (${JSON.stringify(entry.operation)} === "fitWorkContext" && args[1] === null)
          args[1] = undefined;
        const before = JSON.stringify(args);
        let actual;
        try {
          const result = __invoke(...args);
          if (result === undefined) throw new Error("undefined_result");
          actual = {result};
        } catch (error) {
          if (error && error.name === "ApiError" &&
              error.status === 413 && error.code === "context_budget_unrepresentable")
            actual = {error: {type: "ApiError", status: 413, code: error.code}};
          else throw error;
        }
        const validate = (value, active = new Set()) => {
          if (value === null || ["string", "boolean"].includes(typeof value)) return;
          if (typeof value === "number" && Number.isFinite(value)) return;
          if (typeof value !== "object" || active.has(value)) throw new Error("non_json_result");
          if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype &&
              Object.getPrototypeOf(value) !== null) throw new Error("non_json_result");
          if (Object.getOwnPropertySymbols(value).length) throw new Error("non_json_result");
          active.add(value);
          if (Array.isArray(value)) {
            for (const item of value) validate(item, active);
          } else {
            for (const item of Object.values(value)) if (item !== undefined) validate(item, active);
          }
          active.delete(value);
        };
        validate(actual);
        return JSON.stringify({actual, inputUnchanged: JSON.stringify(args) === before});
      })()
    `);
    const encoded = script.runInContext(context, {timeout: 1000});
    if (typeof encoded !== "string" || Buffer.byteLength(encoded) > MAX || denied) fail();
    const value = JSON.parse(encoded);
    strict(value);
    // Undefined object keys have the same omitted-key semantics as HTTP JSON.
    const actual = value.actual;
    actual.checks = {...checks(entry.operation, entry.args, actual), inputUnchanged: value.inputUnchanged};
    output.push({id: entry.id, actual});
  }
  if (denied) fail();
  const encoded = JSON.stringify({schemaVersion: 1, cases: output});
  if (Buffer.byteLength(encoded) > MAX) fail();
  process.stdout.write(encoded + "\n");
}
main().catch(() => {
  process.stderr.write('{"error":{"type":"FixtureExecutionError"}}\n');
  process.exitCode = 2;
});
