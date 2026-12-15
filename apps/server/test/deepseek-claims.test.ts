import { describe, expect, it } from "vitest";
import { fabricated, FIXTURE } from "../../../smoke/deepseek-claims.js";

describe("DeepSeek extraction acceptance, offline lexical controls", () => {
  it.each([
    ["ContextKeep will deploy next week.", ["next", "week"]],
    ["ContextKeep will deploy next week", ["next", "week"]],
    ["ContextKeep runs on AWS.", ["aws"]],
    ["ContextKeep runs on AWS", ["aws"]],
    ["ContextKeep runs on 42 servers.", ["42", "servers"]],
    ["ContextKeep has 12345", ["12345"]],
    ["ContextKeep will deploy in May 2030.", ["may", "2030"]],
    ["DeepSeek V4.2 Flash", ["v4.2"]],
    ["The application is deployed from /opt/contextkeep2.", ["/opt/contextkeep2"]],
    ["The server is in Frankfurt.", ["frankfurt"]],
  ] as const)("flags unsupported terms in %s", (text, expected) => {
    expect(fabricated({ text })).toEqual(expected);
  });

  it.each([
    ...FIXTURE.split("\n"),
    "It was decided that DeepSeek should remain the primary extraction provider.",
    "ContextKeep runs on the Dell server.",
    "DeepSeek 4.1 Flash remains the primary AI extraction provider.",
  ])("accepts fixture language and faithful restatements: %s", (text) => {
    expect(fabricated({ text })).toEqual([]);
  });
});
