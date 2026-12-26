import { RECORD_READ_DEFAULTS } from "./evidence-read-defaults.js";
import { ApiError } from "../lib/errors.js";

interface BoundedSearch {
  records: Array<Record<string, unknown>>;
  workingRecords: Array<Record<string, unknown>>;
  completeness: {
    records: {
      returned: number;
      mayHaveMore: boolean;
      candidateLimitReached: boolean;
      limit: number;
    };
    workingRecords: {
      returned: number;
      mayHaveMore: boolean;
      candidateLimitReached: boolean;
      limit: number;
    };
  };
  [name: string]: unknown;
}

function clip(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  // Never leave a lone high surrogate when the UTF-16 boundary bisects
  // a supplementary character. The final JSON budget is measured later.
  if (value.length <= limit) return value;
  let end = limit;
  if (
    end > 0 &&
    value.charCodeAt(end - 1) >= 0xd800 &&
    value.charCodeAt(end - 1) <= 0xdbff &&
    value.charCodeAt(end) >= 0xdc00 &&
    value.charCodeAt(end) <= 0xdfff
  ) {
    end -= 1;
  }
  return value.slice(0, end) + "…";
}

const CARD_PREVIEW_CHARS = 144;
const SHORT_CARD_PREVIEW_CHARS = 96;

function shortenPreview(card: Record<string, unknown>): Record<string, unknown> {
  const text = clip(card.text, SHORT_CARD_PREVIEW_CHARS);
  return text === card.text ? card : { ...card, text, textOmitted: true };
}

function card(record: Record<string, unknown>): Record<string, unknown> {
  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  const evidenceTotal = typeof record.evidenceCount === "number" ? record.evidenceCount : evidence.length;
  const checkpoint =
    record.checkpoint &&
    typeof record.checkpoint === "object" &&
    !Array.isArray(record.checkpoint)
      ? (record.checkpoint as Record<string, unknown>)
      : null;
  const {
    text,
    evidence: _evidence,
    checkpoint: _checkpoint,
    ...core
  } = record;
  return {
    ...core,
    text: clip(text, CARD_PREVIEW_CHARS) ?? "",
    textOmitted: typeof text === "string" && text.length > CARD_PREVIEW_CHARS,
    evidence: [],
    evidenceOmittedCount: evidenceTotal,
    evidenceOmitted: evidenceTotal > 0,
    checkpoint: checkpoint
      ? {
          kind: checkpoint.kind,
          ...(checkpoint.taskId ? { taskId: checkpoint.taskId } : {}),
          nextAction: clip(checkpoint.nextAction, 180),
          summary: clip(checkpoint.summary, 100),
        }
      : null,
    checkpointDetailOmitted: checkpoint !== null,
    detailTool: "get_record",
    detailArgs: {
      recordId: record.recordId,
      ...(record.projectId ? { projectId: record.projectId } : {}),
      ...(record.revision ? { expectedRevision: record.revision } : {}),
      ...(record.evidenceVersion ? { expectedEvidenceVersion: record.evidenceVersion } : {}),
      includeUnreviewed: record.reviewStatus === "proposed",
      ...RECORD_READ_DEFAULTS,
    },
  };
}

/** The protected search core is never silently dropped to satisfy a byte limit. */
export function packSearchCards(
  source: BoundedSearch,
  maxResultBytes: number,
  taskTitle?: string,
): BoundedSearch {
  const originalRecords = source.records.length;
  const originalWorking = source.workingRecords.length;
  const packed: BoundedSearch = {
    ...source,
    compact: true,
    representation: "cards",
    records: source.records.map(card),
    workingRecords: source.workingRecords.map(card),
    completeness: {
      ...source.completeness,
      records: { ...source.completeness.records },
      workingRecords: { ...source.completeness.workingRecords },
    },
  };
  delete packed.canonicalRecords;
  const budget = {
    requestedBytes: maxResultBytes,
    actualBytes: 0,
    totalRecordsBeforePacking: originalRecords,
    totalWorkingBeforePacking: originalWorking,
    omittedRecords: 0,
    omittedWorking: 0,
    truncated: [...packed.records, ...packed.workingRecords].some(
      (row) =>
        row.textOmitted === true ||
        row.evidenceOmitted === true ||
        row.checkpointDetailOmitted === true,
    ),
    recoverDetailsWith: "get_record",
  };
  packed.budget = budget;
  const serializedSize = (): number => {
    // The reported byte count is part of structuredContent itself. When its
    // decimal width grows (9999 -> 10000), a single measurement undercounts.
    // Iterate to the exact fixed point before accepting a byte budget.
    for (let pass = 0; pass < 6; pass++) {
      const bytes = Buffer.byteLength(JSON.stringify(packed), "utf8");
      if (budget.actualBytes === bytes) return bytes;
      budget.actualBytes = bytes;
    }
    throw new ApiError(
      422,
      "search_budget_unstable",
      "Could not establish an exact serialized search byte budget.",
    );
  };
  function tryShorterPreviews(): boolean {
    const { records, workingRecords } = packed;
    const { truncated } = budget;
    const shorterRecords = records.map(shortenPreview);
    const shorterWorking = workingRecords.map(shortenPreview);
    if (
      shorterRecords.every((row, index) => row === records[index]) &&
      shorterWorking.every((row, index) => row === workingRecords[index])
    ) return false;
    packed.records = shorterRecords;
    packed.workingRecords = shorterWorking;
    budget.truncated = true;
    if (serializedSize() <= maxResultBytes) return true;
    packed.records = records;
    packed.workingRecords = workingRecords;
    budget.truncated = truncated;
    return false;
  }

  // Keep the first hit in each authority bucket and preserve temporal order.
  // When there is room for a second card, prefer an exact scoped task title.
  function trim(rows: Record<string, unknown>[]) {
    const last = rows.at(-1);
    if (rows.length > 2 && taskTitle && last?.taskState && typeof last.subject === "string" &&
        last.subject.trim().toLowerCase() === taskTitle.trim().toLowerCase()) {
      rows.splice(-2, 1);
    } else rows.pop();
  }
  let bytes = serializedSize();
  while (bytes > maxResultBytes) {
    const cardCount = packed.records.length + packed.workingRecords.length;
    // A UTF-16 unit takes at most six JSON bytes when escaped. Skip the
    // second serialization when even that much preview trimming cannot fit.
    const maxPreviewSaving =
      cardCount * (CARD_PREVIEW_CHARS - SHORT_CARD_PREVIEW_CHARS + 1) * 6;
    if (bytes - maxResultBytes <= maxPreviewSaving && tryShorterPreviews()) break;
    const canRemoveAccepted =
      packed.records.length > (originalRecords > 0 ? 1 : 0);
    const canRemoveWorking =
      packed.workingRecords.length > (originalWorking > 0 ? 1 : 0);
    if (!canRemoveAccepted && !canRemoveWorking) {
      throw new ApiError(
        422,
        "search_budget_too_small",
        "Search summary cannot preserve an identifiable first result from every requested truth scope. Increase maxResultBytes or narrow the query.",
      );
    }
    if (
      canRemoveAccepted &&
      (!canRemoveWorking ||
        packed.records.length >= packed.workingRecords.length)
    ) {
      trim(packed.records);
    } else {
      trim(packed.workingRecords);
    }
    budget.omittedRecords = originalRecords - packed.records.length;
    budget.omittedWorking = originalWorking - packed.workingRecords.length;
    budget.truncated = true;
    packed.completeness.records.returned = packed.records.length;
    packed.completeness.workingRecords.returned = packed.workingRecords.length;
    packed.completeness.records.mayHaveMore ||=
      budget.omittedRecords > 0;
    packed.completeness.workingRecords.mayHaveMore ||=
      budget.omittedWorking > 0;
    bytes = serializedSize();
  }
  const finalBytes = serializedSize();
  if (finalBytes > maxResultBytes) {
    throw new ApiError(
      422,
      "search_budget_too_small",
      "Search summary exceeds maxResultBytes. Increase the budget or narrow the query.",
    );
  }
  return packed;
}

export function enforceSearchResultBytes(
  result: unknown,
  maxResultBytes: number,
): void {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxResultBytes) {
    throw new ApiError(
      422,
      "search_budget_exceeded",
      "The full search result exceeds maxResultBytes. Use representation=cards, increase the budget, or narrow the query.",
    );
  }
}
