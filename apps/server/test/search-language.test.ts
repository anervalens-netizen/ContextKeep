import { describe, expect, it } from "vitest";
import { buildSearchProfile, type RetrievedRecordMatch } from "../src/services/search.js";
import { languageEvidence, languageMatch, promoteLanguageMatches } from "../src/services/search-language.js";

const score = (q: string, subject: string, body = "") =>
  languageMatch(buildSearchProfile(q), q)?.(subject, body) ?? 0;

describe("corroborating a translation", () => {
  it("supports either language and explicit two-letter acronyms", () => {
    expect(score("Where is the evening report", "Raportul de seară")).toBeGreaterThan(0);
    expect(score("raportul săptămânal", "Weekly report")).toBeGreaterThan(0);
    expect(score("raportul de la RT", "RT report")).toBeGreaterThan(0);
    expect(score("raportul de la rt", "RT report")).toBe(0);
  });

  it("requires independent concepts and ignores links, fragments and generic filler", () => {
    const q = "Care este raportul lunar pentru Delta?";
    expect(score(q, "Delta", "Monthly report")).toBeGreaterThan(0);
    expect(score(q, "Delta", "Monthly")).toBe(0);
    expect(score(q, "Monthly", "monthly monthly")).toBe(0);
    expect(score(q, "Delta", "https://example.invalid/monthly/report")).toBe(0);
    expect(score(q, "Delta", "report " + " ".repeat(498) + "monthlyCost")).toBe(0);
    expect(score(q, "Raportul lunar Delta")).toBe(0);
    expect(score("Verifică raportul complet fără alte modificări", "Report", "complet fără")).toBe(0);
    expect(score("monthly report Delta PR #17", "Raportul lunar Delta")).toBe(0);
  });

  it("does not promote administrative receipts or a generic environment overlap", () => {
    const row = { type: "fact", predicate: "blocker_resolution", subject: "Port service" };
    expect(languageEvidence(row)).toBe(false);
    expect(languageEvidence({ ...row, predicate: null })).toBe(true);
    const q = "Ce servicii au fost retrase în producție la Delta?";
    expect(score(q, "Delta production schedule")).toBe(0);
    expect(score(q, "Delta production retirement")).toBeGreaterThan(0);
  });

  it("requires the requested production operation even with extra matching words", () => {
    const q = "raport retragere producție Delta";
    expect(score(q, "Delta production raport")).toBe(0);
    expect(score(q, "Delta production report")).toBe(0);
    expect(score(q, "Delta production retirement")).toBeGreaterThan(0);
    const reverse = "Delta weekly production migration report";
    expect(score(reverse, "Delta raport săptămânal producție")).toBe(0);
    expect(score(reverse, "Delta raport săptămânal migrare")).toBeGreaterThan(0);
  });

  it("rejects incidental matches in a longer multi-topic question", () => {
    const q = "weekly report route ferry crew cabin harbor fare timetable rail airport station baggage";
    expect(score(q, "Raportul săptămânal", "route")).toBe(0);
    expect(score(q, "Raportul săptămânal", "route ferry")).toBeGreaterThan(0);
  });
});

it("cuts whole words before stripping links or folding combining marks", () => {
  const q = "Raportul săptămânal Delta";
  for (const prefix of ["weekly https://example.invalid/path ", "weekly e\u0301e\u0301 "]) {
    expect(score(q, "Delta", prefix.padEnd(507) + "reporting")).toBe(0);
    expect(score(q, "Delta", prefix.padEnd(506) + "report ")).toBeGreaterThan(0);
  }
});

it.each(["phrase", "tier"])("can still use the eighth slot after a protected %s", kind => {
  const query = "Raportul săptămânal Delta acum";
  const rows = Array.from({ length: 14 }, (_, i) => ({
    row: { type: "fact", predicate: null, subject: i === 13 ? "Delta weekly report" : "Delta", text: "" },
    temporal: { currentAdjustment: kind === "tier" && i <= 6 ? 12 : 0, eligibility: "dated" },
    phraseMatch: kind === "phrase" && i === 6,
  } as RetrievedRecordMatch));
  const before = rows.slice();
  promoteLanguageMatches(rows, buildSearchProfile(query), query, "2024-06-05T12:00:00Z");
  expect(rows.slice(0, 7)).toEqual(before.slice(0, 7));
  expect(rows[7]).toBe(before[13]);
});
