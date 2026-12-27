import type { SearchRecordDto, SearchTemporalDto } from "@contextkeep/shared";
import { parseWorkingCheckpoint } from "./checkpoint.js";
import { compareInstants, validWriteTime } from "./instant.js";
import { foldMemoryText as fold } from "./memory-freshness.js";
import { reviewReport } from "./search-selection.js";
import type { RetrievedRecordMatch, SearchProfile } from "./search.js";

type Row = Pick<SearchRecordDto, "id" | "subject" | "text" | "valueJson" |
  "projectId" | "recordedAt"> & { type: string; reviewStatus: string; evidenceBasis: string };
type Hit = { row: Row; temporal: SearchTemporalDto; phraseMatch?: boolean; exactIdentifier?: boolean };
// Direct hits stay primary but can still reveal a fork or a reversal.
const protectedHit = (hit: Hit) => hit.phraseMatch || hit.exactIdentifier;
type Reason = NonNullable<SearchTemporalDto["contextOnly"]>;
// Match whole words. Prefixes like "plan" also occur in unrelated nouns.
const secondaryIntent = [
  /\b(?:history|historical|previous|older|before|prior|past|earlier|archive[ds]?|versions?|compare[ds]?|comparing|comparisons?)\b/,
  /\b(?:plans?|planned|planning|schedules?|scheduled|scheduling|todo|next|evidence|artifacts?|links?|urls?|paths?|files?|logs?|sources?|reversals?|blockers?|rollback|revert(?:ed)?)\b/,
  /\b(?:istoric(?:ul|ului|a|e)?|anterior(?:i|ul|a|e)?|vech(?:i|e|iul|ile|ea)|versiun(?:e|ea|ii|i|ile|ilor)|compar(?:a|am|atie|atia|atii|area|are|and))\b/,
  /\b(?:plan(?:ul|ului|uri|urile|urilor)?|planific(?:a|am|are|area|at[aei]?|ari|arile)|program(?:ul|ului|e|ele|elor|are|area|ari|arile|arilor|at[aei]?)?|urmeaza|urmator(?:ul|ii)?|urmatoare(?:a|le)?)\b/,
  /\b(?:dovezi(?:le|lor)?|link(?:ul|uri|urile|urilor)|fisier(?:ul|ului|e|ele|elor)?|calea|surs(?:a|e|ei|ele|elor)|blocaj(?:ul|ului|e|ele|elor)?|revenire(?:a)?)\b/,
];
const words = (s: string) => new Set(fold(s).match(/[\p{L}\p{N}]+/gu));
const clocks = (s: string) => new Set(Array.from(s.matchAll(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![:\d])/g),
  m => Number(m[1]) * 60 + Number(m[2])));
const directText = (r: Row, cp: ReturnType<typeof parseWorkingCheckpoint>) =>
  [r.subject, r.text, cp?.summary, cp?.outcome].join(" ");

function progress(row: Row) {
  if (row.subject !== "task-progress") return;
  let v = row.valueJson;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return; }
  }
  if (!v || typeof v !== "object") return;
  const p = v as Record<string, unknown>;
  if (p.kind !== "task_progress" || typeof p.taskId !== "string" || !p.taskId ||
      typeof p.revision !== "number" || !Number.isSafeInteger(p.revision) || p.revision < 1) return;
  return { task: p.taskId, rev: p.revision, prev: p.previousRecordId };
}

// A newer dated patch report is a lead only. Never infer the deployed version.
function release({ row, temporal }: Hit, text: string) {
  const subject = fold(row.subject);
  const match = /^(.{1,100}?) v(\d{1,6}\.\d{1,6})\.(\d{1,6}) (?:public )?release\b/.exec(subject);
  if (!match || temporal.eligibility !== "dated" || !temporal.rankTime ||
      temporal.currentAdjustment < 0 ||
      /\b(?:alpha|beta|rc\d*|preview|nightly|canary|hotfix|staging|lts|linux|android|ios|windows|macos)\b/.test(subject)) return;
  const uncertain = /\b(?:failed|pending|planned|draft|scheduled|blocked)\b/.test(subject) ||
    /\b(?:rollback|rolled back|revert(?:ed)?|retras|revenire|release failed|failed release|not released|pending release|release pending|not deployed|planned release|release planned|deployment failed)\b/.test(fold(text));
  return { series: match[1] + " v" + match[2], patch: Number(match[3]), at: temporal.rankTime, uncertain };
}

// The caller supplies one bounded, filtered proposal window. No extra reads,
// joins to current task state, or comparisons with other projects.
export function markContext(q: string, profile: SearchProfile, hits: Hit[], promote?: RetrievedRecordMatch[]) {
  const query = fold(q);
  if (secondaryIntent.some(pattern => pattern.test(query))) return;
  const times = clocks(query);
  const checkDelivery = times.size > 0 && /\b(?:ajuns|sent|delivered|arrived|received|confirmed|confirmat\w*|mers|trimis\w*|primit\w*)\b/.test(query);
  // A present-tense release-status question need not say "latest".
  // Keep the normal lexical order and all existing historical safeguards.
  const asksReleaseStatus = /\b(?:care (?:e|este) (?:starea|statusul) (?:publicarii|lansarii|livrarii)|what is the (?:release status|status of the release))\b/.test(query);
  const compareReleases = (profile.currentIntent || asksReleaseStatus) &&
    !profile.historicalIntent && !/\d+\.\d+/.test(query);
  const topic = new Set(profile.tokens.filter(t => /^\p{L}{3,}$/u.test(t)));
  const direct = new Map<string, Set<string>>();
  const steps = new Map<string, { hit: Hit; task: string; rev: number; tokens: string[] }>();
  const children = new Map<string, string | null>();
  const versions: { hit: Hit; version: NonNullable<ReturnType<typeof release>> }[] = [];
  for (const hit of hits) {
    const { row, temporal } = hit;
    if (!row.projectId || row.type !== "fact" || row.reviewStatus !== "proposed" ||
        row.evidenceBasis !== "agent_report" || !validWriteTime(row.recordedAt) ||
        !["dated", "unknown"].includes(temporal.eligibility)) continue;
    const cp = parseWorkingCheckpoint(row.valueJson);
    const step = progress(row);
    if (!cp && !step) continue;
    const text = directText(row, cp);
    const body = step || promote || (cp?.artifactRefs.length && topic.size >= 2) ? words(text) : undefined;
    if (promote && body && !protectedHit(hit)) direct.set(row.id, body);
    if (step && body) {
      const tokens = [...topic].filter(w => body.has(w));
      steps.set(row.id, { hit, task: step.task, rev: step.rev, tokens });
      if (typeof step.prev === "string") children.set(step.prev, children.has(step.prev) ? null : row.id);
    }
    if (!cp) continue;
    if (!protectedHit(hit) && checkDelivery && cp.nextAction) {
      const plan = clocks(cp.nextAction), observed = clocks(text);
      if ([...times].every(t => plan.has(t) && !observed.has(t))) temporal.contextOnly = "planned_time";
    }
    if (!protectedHit(hit) && !temporal.contextOnly && body && cp.artifactRefs.length && topic.size >= 2 &&
        ![...topic, ...profile.concepts].some(t => body.has(t))) {
      const refs = words(cp.artifactRefs.join(" "));
      if ([...topic].filter(t => refs.has(t)).length >= 2) temporal.contextOnly = "artifact_match";
    }
    if (compareReleases && !cp.taskId && cp.projectLevelIntent === "project_note") {
      const version = release(hit, text);
      if (version) versions.push({ hit, version });
    }
  }
  // Keep the latest transition together. A gap, fork or topic change stops the chain.
  for (const { hit, task, rev, tokens } of steps.values()) {
    if (protectedHit(hit) || tokens.length < 2) continue;
    let last = hit;
    for (const offset of [1, 2]) {
      const id = children.get(last.row.id);
      const next = id && steps.get(id);
      if (!next || next.task !== task || next.rev !== rev + offset ||
          next.hit.row.projectId !== hit.row.projectId ||
          compareInstants(next.hit.row.recordedAt, last.row.recordedAt) <= 0 ||
          !tokens.every(t => next.tokens.includes(t))) break;
      last = next.hit;
      if (offset === 2) hit.temporal.contextOnly = "earlier_progress";
    }
  }
  for (const { hit, version } of versions) {
    if (protectedHit(hit) || hit.temporal.contextOnly) continue;
    const series = versions.filter(v => v.hit.row.projectId === hit.row.projectId && v.version.series === version.series);
    if (series.some(v => v.version.uncertain)) continue;
    if (series.some(({ hit: other, version: newer }) =>
        !other.temporal.contextOnly && newer.patch > version.patch && compareInstants(newer.at, version.at) > 0 &&
        compareInstants(other.row.recordedAt, hit.row.recordedAt) > 0)) {
      hit.temporal.contextOnly = "earlier_patch";
    }
  }
  if (promote) promoteDirect(promote, profile, direct);
}

// Move at most one direct multi-term match into the first page. Estimate
// specificity inside the already-scored window, never from other projects.
function promoteDirect(rows: RetrievedRecordMatch[], profile: SearchProfile, direct: Map<string, Set<string>>) {
  const tokens = [...new Set(profile.tokens.filter(t => /^\p{L}{4,}$/u.test(t)))];
  if (tokens.length < 2) return;
  const counts = new Map<string, number>();
  const coverage = rows.map(({ row, temporal }) => {
    const body = direct.get(row.id);
    if (!body || temporal.currentAdjustment < 0 || temporal.contextOnly || reviewReport(row.subject)) return [];
    const matches = tokens.filter(w => body.has(w));
    for (const word of matches) counts.set(word, (counts.get(word) ?? 0) + 1);
    return matches;
  });
  let best = -1, strength = 0;
  coverage.forEach((matches, i) => {
    if (matches.length < 2) return;
    const weight = matches.reduce((sum, w) => sum + Math.log(rows.length / counts.get(w)!), 0);
    if (weight > strength) { best = i; strength = weight; }
  });
  if (best < 6 || rows.slice(5, best).some(x => x.phraseMatch || x.exactIdentifier)) return;
  rows.splice(5, 0, ...rows.splice(best, 1));
}

const hints: Record<Reason, string> = {
  planned_time: "Requested times occur in a next step. Delivery is unconfirmed. Verify the event date, local time and receipt before answering.",
  artifact_match: "Artifact names match. Check the underlying text before citing.",
  earlier_progress: "Later linked progress is available. Verify the applicable revision.",
  earlier_patch: "A newer patch report exists. Check the installed version and possible reversals.",
};

export function separateContext(result: { workingRecords: SearchRecordDto[]; ranking?: { notes: string[] } }) {
  const context = (r: SearchRecordDto) => Number(!!r.temporal?.contextOnly);
  result.workingRecords.sort((a, b) => context(a) - context(b));
  if (!result.ranking) return;
  const notes = result.ranking.notes = result.ranking.notes.filter(n => !Object.values(hints).includes(n));
  for (const r of result.workingRecords) {
    const why = r.temporal?.contextOnly;
    if (why && !notes.includes(hints[why])) notes.push(hints[why]);
  }
}
