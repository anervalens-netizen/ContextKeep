import { foldMemoryText, reviewOverdue } from "./memory-freshness.js";
import { reviewReport } from "./search-selection.js";
import type { RetrievedRecordMatch, SearchProfile } from "./search.js";

// Closed vocabulary for corroborating direct evidence. These forms never
// expand an FTS query, a scope, an identifier or a synthesis assertion.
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
  "retirement retired retrase retras retragerea retrasa dezafectarea",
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
const concept = (word: string) => forms.get(word) ?? word;

export function languageMatch(profile: SearchProfile, q: string) {
  if (profile.identifiers.length || /\d/u.test(q) || !profile.tokens.some(t => forms.has(t))) return;
  const acronyms = new Set((q.match(/\b[A-Z]{2}\b/g) ?? []).map(t => t.toLowerCase()));
  const terms = new Set(profile.tokens.filter(t =>
    !generic.test(t) && (/^\p{L}{3,}$/u.test(t) || acronyms.has(t))));
  const wanted = new Set([...terms].map(concept));
  if (wanted.size < 2) return;
  const minimum = Math.max(2, Math.ceil(wanted.size / 4));

  return (subject: string, text: string) => {
    const direct = new Set<string>();
    const titles = new Set<string>();
    const literal = new Set<string>();
    for (const [index, field] of [subject, text].entries()) {
      const excerpt = foldMemoryText(field.slice(0, 513)).replace(/https?:\/\/\S+/gu, " ");
      for (const token of excerpt.matchAll(/[\p{L}\p{N}]+/gu)) {
        const word = token[0];
        if (token.index + word.length > 512) break;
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
    return direct.size * 10 + Math.min(titles.size, 9);
  };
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
    if (row.type !== "fact" || hit.exactIdentifier || hit.phraseMatch || temporal.contextOnly ||
        temporal.currentAdjustment < 0 || !["dated", "unknown"].includes(temporal.eligibility) ||
        reviewOverdue(row, now) || reviewReport(row.subject)) return [];
    const score = match(row.subject, row.text);
    return score ? [{ hit, score, index }] : [];
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  let slot = 6;
  for (const { hit } of ranked) {
    const from = rows.indexOf(hit);
    if (from < slot) continue;
    if (rows.slice(slot, from).some(other => other.phraseMatch || other.exactIdentifier ||
        (profile.currentIntent && Math.sign(other.temporal.currentAdjustment) !==
          Math.sign(hit.temporal.currentAdjustment)))) continue;
    rows.splice(slot, 0, ...rows.splice(from, 1));
    if (++slot === 8) break;
  }
}
