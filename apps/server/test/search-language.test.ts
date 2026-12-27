import { describe, expect, it } from "vitest";
import { buildSearchProfile } from "../src/services/search.js";
import { languageMatch } from "../src/services/search-language.js";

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

  it("rejects incidental matches in a longer multi-topic question", () => {
    const q = "weekly report route ferry crew cabin harbor fare timetable rail airport station baggage";
    expect(score(q, "Raportul săptămânal", "route")).toBe(0);
    expect(score(q, "Raportul săptămânal", "route ferry")).toBeGreaterThan(0);
  });
});
