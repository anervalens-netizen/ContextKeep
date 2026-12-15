// Pure fixture and lexical proxy, shared by CI and the manual live harness.
// This catches novel terms. It cannot prove the semantics of recombined terms.
export const FIXTURE = [
  "ContextKeep is currently running on the Dell server.",
  "The application is deployed from /opt/contextkeep.",
  "DeepSeek V4.1 Flash is the primary AI extraction provider.",
  "OpenAI is currently disabled.",
  "Decision: DeepSeek should remain the primary extraction provider.",
  "Action: improve the ContextKeep desktop navigation layout.",
].join("\n");

function tokens(text: string): string[] {
  // Preserve paths, hostnames, dates and versions as whole tokens. A sentence
  // terminator must not turn a short name into a different word.
  return text.normalize("NFKC").toLowerCase()
    // Drop only an attached possessive or contracted 's. Keep the name
    // itself and any standalone "s" subject to the normal vocabulary check.
    .replace(/([\p{L}\p{N}])['’]s(?![\p{L}\p{N}])/gu, "$1")
    .match(/\/?[\p{L}\p{N}]+(?:[./-][\p{L}\p{N}]+)*/gu) ?? [];
}

const allowed = new Set([
  ...tokens(FIXTURE),
  // Grammatical words, without a blanket exception for short words or numbers.
  "a", "an", "and", "as", "at", "by", "for", "in", "it", "of", "or", "that",
  "this", "to", "was", "will", "with", "be", "been", "has",
  // Attribution, e.g. "It was decided that ...".
  "decided", "decide", "decides", "stated", "states", "reported", "reports",
  "noted", "notes", "mentioned", "mentions", "according", "described",
  "describes", "indicated", "indicates", "says", "said", "added", "adds",
  // Only known fixture variants. A common prefix does not validate a new
  // release number, service name or installation path.
  "run", "runs", "deploy", "deploys", "deploying", "deployment", "remains",
  "improving", "improves", "opt/contextkeep", "4.1",
]);

export function fabricated(candidate: { text: string }): string[] {
  return tokens(candidate.text).filter((word) => !allowed.has(word));
}
