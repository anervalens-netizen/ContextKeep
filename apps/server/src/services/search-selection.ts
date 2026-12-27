import type { SearchProfile, RetrievedRecordMatch } from "./search.js";
import { compareInstants, validWriteTime } from "./instant.js";
import { foldMemoryText as fold, reviewOverdue } from "./memory-freshness.js";

// Fold accents before matching. Include the definite and genitive forms
// used in Romanian questions about a specific review, status or blocker.
const reviewIntent = /\b(?:review(?:s|ul|ului|uri|urile|urilor)?|recenzi(?:e|a|ei|i|ile|ilor)|revizuir(?:e|ea|i|ii|ile|ilor))\b/;
const releaseIntent = /\b(?:production|prod|producti(?:e|a|ei)|lansar(?:e|ea|ii)|livrar(?:e|ea|ii)|release|deploy(?:ed|ment)?|livrat[aei]?|instalat[aei]?|ruleaza|running|live|current|acum|status(?:ul|ului)?)\b/;
const blockerIntent = /\b(?:blocked|blocking|blockers?|blocat[aei]?|blocaj(?:ul|ului|e|ele|elor)?|blocheaza)\b/;

// Keep exact, historical and intentional review lookups on their normal path.
export function conversational(profile: SearchProfile) {
  return !profile.historicalIntent && !profile.identifiers.length &&
    profile.tokens.length >= 3 &&
    !profile.tokens.some(t => reviewIntent.test(t));
}

export function reviewReport(subject: string) {
  return /^(?:.{1,60} )?(?:pr|code|pull request) review (?:evidence|report)(?:\b|:)/iu.test(subject);
}

// Reserve alternatives to repeated automation in the same project and eligibility group.
// The first report retains its place. All repeats remain available for backfill.
export function diversify<T>(
  rows: T[],
  group: (row: T) => string | undefined,
  report: (row: T) => boolean,
): T[] {
  const groups = new Map<string, { slots: number[]; first: T[]; repeats: T[] }>();
  rows.forEach((row, i) => {
    const key = group(row);
    if (!key) return;
    let items = groups.get(key);
    if (!items) groups.set(key, items = { slots: [], first: [], repeats: [] });
    items.slots.push(i);
    if (!report(row)) items.first.push(row);
    else items.repeats.push(row);
  });
  const result = rows.slice();
  for (const { slots, first, repeats } of groups.values()) {
    if (!first.length || repeats.length < 2) continue;
    const keep = slots.findIndex(i => rows[i] === repeats[0]);
    first.splice(keep, 0, ...repeats.slice(0, 1));
    const ordered = first.concat(repeats.slice(1));
    slots.forEach((slot, i) => { result[slot] = ordered[i]!; });
  }
  return result;
}

// Estimate term specificity from an already bounded lexical sample. No global
// vocabulary, data-dependent stop list across projects or per-term SQL scans.
export function focusTerms(profile: SearchProfile, sample: string[]) {
  const words = [...new Set(profile.tokens)].filter(t => /^\p{L}{4,}$/u.test(t) &&
    !/^(?:what|which|about|those|these|that|were|have|with|from|when|please|today|currently|current|acum|sunt|niste|despre|facut|fost|cateva|vreau|zile|active|ruleaza)$/.test(t)).slice(0, 16);
  const documents = sample.map(text => new Set(fold(text).match(/[\p{L}\p{N}]+/gu)));
  const count = (word: string) => documents.filter(d => d.has(word)).length;
  return words.map(word => ({ word, n: count(word) }))
    .filter(x => x.n > 0 && x.n * 2 < sample.length)
    .sort((a, b) => b.word.length - a.word.length || a.n - b.n)
    .slice(0, 4).map(x => x.word);
}

const reference = /\bpr(?:-ul|-ului)?\s*#\s*([1-9]\d{0,8})(?![\p{L}\p{N}_-])/gu;
function singleReference(text: string) {
  const normalized = fold(text);
  const numbers = new Set(Array.from(normalized.matchAll(reference), m => m[1]));
  for (const match of normalized.matchAll(/#\s*(\d+)/g)) {
    if (!numbers.has(match[1])) return;
  }
  return numbers.size === 1 ? [...numbers][0] : undefined;
}

export function releaseReference(query: string) {
  const q = fold(query);
  if (!releaseIntent.test(q) || reviewIntent.test(q) || blockerIntent.test(q) ||
      /\b(?:before|why|istoric|inainte|de ce)\b/.test(q)) return;
  return singleReference(q);
}

// Only compare direct reports about one explicit PR inside the same scoped
// working bucket. A newer report is a discovery lead, never proof of delivery.
// A dated observation and a capture-only report have different clocks.
export function referenceRanks(
  matches: RetrievedRecordMatch[], number: string, now: string,
) {
  const latest = new Map<string, string>();
  const reports = new Map<string, { clock: "observation" | "report"; time: string; pending: boolean }>();
  for (const { row, temporal } of matches) {
    if (row.reviewStatus !== "proposed" || row.evidenceBasis !== "agent_report" ||
        row.type !== "fact" || reviewOverdue(row, now) ||
        !["dated", "unknown"].includes(temporal.eligibility)) continue;
    const text = row.subject + " " + row.text;
    if (singleReference(text) !== number) continue;
    const time = temporal.rankTime ?? row.recordedAt;
    if (!validWriteTime(time) || compareInstants(time, now) > 0) continue;
    const clock = temporal.rankTime ? "observation" : "report";
    const pending = /\b(?:pending|awaiting|waiting|blocked|in asteptare(?:a)?|astept|asteapta|blocat\w*|deschis|open|ruleaza analiza)\b/.test(fold(text));
    reports.set(row.id, { clock, time, pending });
    const previous = latest.get(clock);
    if (!previous || compareInstants(time, previous) > 0) latest.set(clock, time);
  }
  const ranks = new Map<string, number>();
  for (const { row, temporal } of matches) {
    const info = reports.get(row.id);
    if (!info) continue;
    if (compareInstants(info.time, latest.get(info.clock)!) === 0) {
      ranks.set(row.id, 1);
    } else {
      temporal.newerReference = info.clock;
      if (info.pending) ranks.set(row.id, -1);
    }
  }
  return ranks;
}

// A question about passing review can also look historical ("a trecut").
// Match direct review evidence without converting it into a release claim.
export function reviewReference(query: string) {
  const q = fold(query);
  if (!reviewIntent.test(q) || blockerIntent.test(q)) return;
  return singleReference(q);
}

export function reviewMatches(matches: RetrievedRecordMatch[], number: string, now: string) {
  const ids = new Set<string>();
  for (const { row, temporal } of matches) {
    if (row.type !== "fact" || reviewOverdue(row, now) ||
        !["dated", "unknown"].includes(temporal.eligibility)) continue;
    const time = temporal.rankTime ?? row.recordedAt;
    if (!validWriteTime(time) || compareInstants(time, now) > 0) continue;
    const text = fold(row.subject + " " + row.text);
    if (!reviewIntent.test(text)) continue;
    // Normalize only explicit pull links. Ambiguous numbers still abstain.
    const normalized = text.replace(
      /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?=$|[\s#/?.,)])/gu,
      " PR #$1 ",
    );
    if (singleReference(normalized) === number) ids.add(row.id);
  }
  return ids;
}
