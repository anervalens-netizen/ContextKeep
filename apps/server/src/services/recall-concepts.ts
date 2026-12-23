import { foldMemoryText } from "./memory-freshness.js";

// Closed vocabulary. Never turn arbitrary words, dates or identifiers into FTS operators.
const groups = {
  transfer:
    "transfer transferuri transferul transfera transferam transferarea transferat transferata mutam muta mutare mutarea mutat mutata relocare relocate move reassign reassignment",
  staff:
    "staff employee employees worker personnel angajat angajatul angajata salariat salariata personal personalului coleg colegul colega colegei agent agenti agentului agentul angajati angajatilor colegele colegii",
  shop: "shop store branch magazin magazinul magazinului magazine punctul locatie locatia sediu",
  hire: "angajare angajarea angajari angajam hire hiring recruitment",
  resignation:
    "demisie demisia demisii plecare incetare incetarea resignation termination",
  restore:
    "restore restores recovery recuperare recuperam recuperez restabilire restaurare restauram refacere refacem revenire",
  backup: "backup backups backupul salvari salvare copia copii copie",
  restart: "restart restartare restartam repornire repornim repornirea reboot",
  deployment:
    "deploy deployment deploys deployam lansare publicare publicam livrare livram",
  production: "production prod productie productia",
  access: "access acces accesul permisiune permisiuni permissions",
  prohibit: "interzis interzisa forbidden prohibited forbid",
  retention: "retention retentie pastrare pastram pastrat keep retain",
  procedure:
    "procedure procedura proceduri procedurile runbook workflow protocol instructiuni reguli policy",
};
const vocabulary = new Map<string, string>();
for (const [concept, words] of Object.entries(groups)) {
  for (const word of words.split(" ")) vocabulary.set(word, concept);
}

export function recallTerms(text: string) {
  return new Set(
    (foldMemoryText(text).match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter(
        (t) =>
          t.length >= 3 &&
          !/^(?:the|are|and|for|din|prin|pentru|sau|care|este|mai|cum|fost|unui|unei|alt|alta|aceasta|trebuie|vreau|with|from|this|that|should|work|capture|working|memory)$/.test(
            t,
          ),
      )
      .map((t) => vocabulary.get(t) ?? t),
  );
}

export function excludesStaffMove(text: string) {
  return /\b(?:temporar\w*|temporary|tura|ture|schimbul|shift|comision\w*|commission|doar azi|o zi|one day|fisiere?|files?|bancar\w*|server\w*|software|bot|codex|ai)\b/u.test(
    foldMemoryText(text),
  );
}

// Require a second independent signal. A file transfer, a temporary shift
// or moving software agents between machines is not a personnel change.
export function recallIntent(text: string) {
  const folded = foldMemoryText(text);
  const terms = recallTerms(text);
  if (terms.has("backup") && terms.has("restore")) return "restore";
  if (terms.has("deployment") && terms.has("production")) return "deployment";
  if (excludesStaffMove(text)) return;
  if (
    terms.has("transfer") &&
    terms.has("staff") &&
    (terms.has("shop") ||
      /\b(?:transfer\w*|permanent\w*|definitiv\w*|relocate|reassign\w*)\b/.test(
        folded,
      ))
  )
    return "transfer";
  return;
}
export type RecallIntent = ReturnType<typeof recallIntent>;

export function expansion(intent: RecallIntent) {
  if (intent === "transfer")
    return ["transfer", "personalului", "angajat", "reassign"];
  if (intent === "restore")
    return ["restaur", "recuper", "restore", "recovery", "backup"];
  if (intent === "deployment")
    return ["deploy", "livrare", "publicare", "productie", "production"];
  return [];
}

export function ruleMatch(
  intent: RecallIntent,
  row: { type: string; subject: string; text: string },
) {
  if (!intent || (row.type !== "decision" && row.type !== "constraint"))
    return false;
  const terms = recallTerms(row.subject + " " + row.text);
  if (!terms.has(intent)) return false;
  if (intent === "transfer")
    return (
      terms.has("staff") &&
      (terms.has("hire") ||
        terms.has("resignation") ||
        (terms.has("procedure") && terms.has("shop")))
    );
  return (
    terms.has(intent === "restore" ? "backup" : "production") &&
    terms.has("procedure")
  );
}
