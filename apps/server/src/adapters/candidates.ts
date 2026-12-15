import {
  CandidateRecordInput,
  type AdapterCandidate,
  type AdapterExtractResult,
} from "@contextkeep/shared";
import { z } from "zod";

const text = z.string().refine((value) => !value.includes("\0"));
const requiredText = text.refine((value) => value.trim().length > 0);

// Persistence serializes this field independently. A cyclic value, BigInt or
// excessive nesting from an adapter should invalidate only that candidate.
const jsonValue = z.unknown().refine((value) => {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
});

// Strip unknown provider fields and validate before applying defaults. Invalid
// evidence must never be silently converted into a supporting relationship.
const candidateSchema = CandidateRecordInput.extend({
  subject: requiredText,
  predicate: text.nullable().default(null),
  valueJson: jsonValue.default(null),
  text: requiredText,
  taskStatus: CandidateRecordInput.shape.taskStatus.default(null),
  sourceEventAt: text.nullable().default(null),
  excerptId: requiredText,
  relation: CandidateRecordInput.shape.relation.default("supports"),
  confidence: CandidateRecordInput.shape.confidence.default(null),
});

/**
 * Validate each sibling independently at the provider boundary and again at
 * persistence (including adapters without a provider parser). Only adapters
 * supply prior counts, never fields copied from a raw response envelope.
 */
export function validateCandidates(
  raw: readonly unknown[],
  excerptIds: ReadonlySet<string>,
  prior?: AdapterExtractResult["candidateDiagnostics"],
) {
  const candidates: AdapterCandidate[] = [];
  let invalidProviderCandidates = prior?.invalidProviderCandidates ?? 0;
  let invalidExcerptCandidates = prior?.invalidExcerptCandidates ?? 0;
  let clampedOwnerDeclarations = prior?.clampedOwnerDeclarations ?? 0;
  for (const value of raw) {
    const parsed = candidateSchema.safeParse(value);
    if (!parsed.success) {
      invalidProviderCandidates++;
      continue;
    }
    const candidate = parsed.data;
    if (!excerptIds.has(candidate.excerptId)) {
      invalidExcerptCandidates++;
      continue;
    }
    // A20: extraction alone cannot establish owner-confirmed evidence.
    if (candidate.evidenceBasis === "owner_declaration") {
      clampedOwnerDeclarations++;
      candidate.evidenceBasis = "agent_report";
    }
    candidates.push(candidate);
  }
  return {
    candidates,
    candidateDiagnostics: { invalidProviderCandidates, invalidExcerptCandidates, clampedOwnerDeclarations },
  };
}
