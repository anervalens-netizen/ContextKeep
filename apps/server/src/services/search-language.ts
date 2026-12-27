import { foldMemoryText, reviewOverdue } from "./memory-freshness.js";
import { reviewReport } from "./search-selection.js";
import type { RetrievedRecordMatch, SearchProfile } from "./search.js";

// Closed vocabulary for corroborating direct evidence. Only the scoped title
// lookup below may use these forms outside the existing candidates.
const forms = new Map<string, string>();
for (const group of [
  "daily zilnic zilnica zilnice",
  "hourly orar orara orare",
  "weekly saptamanal saptamanala saptamanale",
  "monthly lunar lunara lunare",
  "morning dimineata diminetii",
  "evening seara serii",
  "permanent permanenta permanente",
  "migration migrate migrated migrare migrarea migrarii mutarea",
  "retirement retired retrase retras retragere retragerea retrasa dezafectarea",
  "production productie productia",
  "calendar calendars calendarele calendarul",
  "inventory inventories inventare inventar inventarul inventarelor",
  "intake preluare preluarea",
  "report reports raport raportul rapoarte",
  "service services serviciu servicii serviciilor",
  "upload uploadul incarcarea",
  "download descarcare descarcarea",
  "export exports exportul exporturi",
  "import imports importul importuri",
  "installation installed instalare instalarea instalat",
  "recovery recuperare recuperarea restaurare restaurarea",
]) {
  const tokens = group.split(" ");
  for (const token of tokens) forms.set(token, tokens[0]!);
}

const generic = /^(?:fara|doar|vreau|complet|verifica|pana|atunci|continua|cand|apoi|aici|pot|despre|pentru|dupa|cum|era|este|sunt|toate|care|unde|mai|fost|acum|ultima|starea|status|what|when|where|why|the|this|that|was|were|all|with|from|for|and|current|latest)$/;
const changes = new Set([
  "migration", "retirement", "intake", "upload", "download", "export", "import", "installation", "recovery",
]);
const concept = (word: string) => forms.get(word) ?? word;

// Retrieve compound operation names even when neither word occurs literally.
// Only dictionary words enter MATCH. Recheck whole words after FTS stemming.
export function translatedTitle(profile: SearchProfile, q: string) {
  if (profile.currentIntent || profile.historicalIntent || profile.identifiers.length ||
      /\d/u.test(q) || profile.tokens.length > 12 ||
      profile.rawTokens.some(word => /^(?:fara|nu|not|without|except|before)$/.test(word))) return;
  const keys = new Set(profile.tokens.filter(word => forms.has(word)).map(concept));
  if (keys.size < 2 || keys.size > 3 || ![...keys].some(key => changes.has(key))) return;
  const qualifiers = profile.tokens.filter(word => !forms.has(word) &&
    !/^(?:livrat|delivered|review|dupa|after|stim|avem|about|tell|dovada|decurs|despre|fost|was|were)$/.test(word));
  const groups = [...keys].map(key => [...forms].filter(([, value]) => value === key)
    .map(([word]) => '"' + word + '"').join(" OR "));
  const literal = new Set(profile.tokens);
  return {
    expression: "subject : (" + groups.map(group => "(" + group + ")").join(" AND ") + ")",
    matches(subject: string) {
      if (subject.length > 512 || /https?:\/\//iu.test(subject)) return false;
      const words: string[] = foldMemoryText(subject).match(/[\p{L}\p{N}]+/gu) ?? [];
      const concepts = new Set(words.map(concept));
      const exact = new Set(words.filter(word => literal.has(word)).map(concept));
      return qualifiers.every(word => words.includes(word)) &&
        [...keys].every(key => concepts.has(key)) && [...keys].some(key => !exact.has(key));
    },
  };
}

export function languageMatch(profile: SearchProfile, q: string) {
  if (profile.identifiers.length || /\d/u.test(q) || !profile.tokens.some(t => forms.has(t))) return;
  const acronyms = new Set((q.match(/\b[A-Z]{2}\b/g) ?? []).map(t => t.toLowerCase()));
  const terms = new Set(profile.tokens.filter(t =>
    !generic.test(t) && (/^\p{L}{3,}$/u.test(t) || acronyms.has(t))));
  const wanted = new Set([...terms].map(concept));
  if (wanted.size < 2) return;
  const requestedChanges = [...wanted].filter(key => changes.has(key));
  const minimum = Math.max(2, Math.ceil(wanted.size / 4));

  return (subject: string, text: string) => {
    const direct = new Set<string>();
    const titles = new Set<string>();
    const literal = new Set<string>();
    for (const [index, field] of [subject, text].entries()) {
      // Check the raw boundary before normalization or link removal can
      // shorten the string and turn a clipped prefix into a complete term.
      const raw = field.slice(0, 512);
      const whole = /^[\p{L}\p{M}\p{N}]/u.test(field.slice(512, 514)) ||
        /[\uD800-\uDBFF]$/.test(raw)
        ? raw.replace(/[\p{L}\p{M}\p{N}]+[\uD800-\uDBFF]?$/u, "") : raw;
      const excerpt = foldMemoryText(whole).replace(/https?:\/\/\S+/gu, " ");
      for (const word of excerpt.match(/[\p{L}\p{N}]+/gu) ?? []) {
        const key = concept(word);
        if (!wanted.has(key)) continue;
        direct.add(key);
        if (!index) titles.add(key);
        if (terms.has(word)) literal.add(key);
      }
    }
    // Require a translated or inflected term plus independent support.
    // Two terms alone must both be in the title.
    if (direct.size < minimum || literal.size === direct.size ||
        (direct.size < 3 && titles.size < 2)) return 0;
    // Environment and report words cannot stand in for an explicit
    // production change, even if several incidental terms also match.
    if (wanted.has("production") && requestedChanges.length &&
        !requestedChanges.some(key => direct.has(key))) return 0;
    if (direct.size === 2 && direct.has("production") && wanted.size > 2 &&
        ![...direct].some(key => key !== "production" && !literal.has(key))) return 0;
    return direct.size * 10 + Math.min(titles.size, 9);
  };
}

// Operational receipts remain searchable in their original order.
export function languageEvidence(row: { type: string; predicate: string | null; subject: string }) {
  return row.type === "fact" && row.predicate !== "blocker_resolution" && !reviewReport(row.subject);
}

/** Keep the first six and all protected hits. Use at most two further
 * places for corroborated evidence within the same temporal tier. */
export function promoteLanguageMatches(
  rows: RetrievedRecordMatch[], profile: SearchProfile, query: string, now: string,
) {
  const match = languageMatch(profile, query);
  if (!match) return;
  const exact = foldMemoryText(query.trim());
  if (rows.some(hit => foldMemoryText(hit.row.subject.trim()) === exact)) return;
  const ranked = rows.flatMap((hit, index) => {
    const { row, temporal } = hit;
    if (!languageEvidence(row) || hit.exactIdentifier || hit.phraseMatch || temporal.contextOnly ||
        temporal.currentAdjustment < 0 || !["dated", "unknown"].includes(temporal.eligibility) ||
        reviewOverdue(row, now)) return [];
    const score = match(row.subject, row.text);
    return score ? [{ hit, score, index }] : [];
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  for (let slot = 6; slot < Math.min(rows.length, 8); slot++) {
    for (const { hit } of ranked) {
      const from = rows.indexOf(hit);
      if (from < slot) continue;
      if (rows.slice(slot, from).some(other => other.phraseMatch || other.exactIdentifier ||
          (profile.currentIntent && Math.sign(other.temporal.currentAdjustment) !==
            Math.sign(hit.temporal.currentAdjustment)))) continue;
      rows.splice(slot, 0, ...rows.splice(from, 1));
      break;
    }
  }
}
