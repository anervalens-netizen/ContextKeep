import type { SearchRecordDto, SearchTemporalDto } from "@contextkeep/shared";
import { parseWorkingCheckpoint } from "./checkpoint.js";
import { compareInstants, validWriteTime } from "./instant.js";
import { foldMemoryText as fold } from "./memory-freshness.js";
import { reviewReport } from "./search-selection.js";
import type { RetrievedRecordMatch, SearchProfile } from "./search.js";

type Row = Pick<SearchRecordDto, "id" | "subject" | "text" | "valueJson" |
  "projectId" | "recordedAt"> & { type: string; reviewStatus: string; evidenceBasis: string };
type Hit = { row: Row; temporal: SearchTemporalDto };
type Reason = NonNullable<SearchTemporalDto["contextOnly"]>;
const secondaryIntent = /\b(?:istoric\w*|anterior\w*|vech\w*|history|previous|older|before|versiun\w*|versions?|compar\w*|plan\w*|program\w*|schedul\w*|todo|next|urmeaza|urmator\w*|dovezi|evidence|artifact\w*|link\w*|urls?|fisier\w*|calea|paths?|files?|logs?|sources?|surs\w*|historical|past|prior|earlier|archive[ds]?|revers\w*|blocaj\w*|blocker\w*|rollback|revert|revenire)\b/;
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
  if (!match || temporal.contextOnly || temporal.eligibility !== "dated" || !temporal.rankTime ||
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
  if (secondaryIntent.test(query)) return;
  const times = clocks(query);
  const checkDelivery = times.size > 0 && /\b(?:ajuns|sent|delivered|arrived|received|confirmed|confirmat\w*|mers|trimis\w*|primit\w*)\b/.test(query);
  const compareReleases = profile.currentIntent && !/\d+\.\d+/.test(query);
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
    if (promote && body) direct.set(row.id, body);
    if (step && body) {
      const tokens = [...topic].filter(w => body.has(w));
      steps.set(row.id, { hit, task: step.task, rev: step.rev, tokens });
      if (typeof step.prev === "string") children.set(step.prev, children.has(step.prev) ? null : row.id);
    }
    if (!cp) continue;
    if (checkDelivery && cp.nextAction) {
      const plan = clocks(cp.nextAction), observed = clocks(text);
      if ([...times].every(t => plan.has(t) && !observed.has(t))) temporal.contextOnly = "planned_time";
    }
    if (!temporal.contextOnly && body && cp.artifactRefs.length && topic.size >= 2 &&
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
    if (tokens.length < 2) continue;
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
    const series = versions.filter(v => v.hit.row.projectId === hit.row.projectId && v.version.series === version.series);
    if (series.some(v => v.version.uncertain)) continue;
    if (series.some(({ hit: other, version: newer }) =>
        newer.patch > version.patch && compareInstants(newer.at, version.at) > 0 &&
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
