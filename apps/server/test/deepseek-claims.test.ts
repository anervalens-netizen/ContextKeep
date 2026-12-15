import { describe, expect, it } from "vitest";
import { fabricated, FIXTURE } from "../../../smoke/deepseek-claims.js";

describe("DeepSeek extraction acceptance, offline lexical controls", () => {
  it.each([
    ["ContextKeep will deploy next week.", ["next", "week"]],
    ["ContextKeep will deploy next week", ["next", "week"]],
    ["ContextKeep runs on AWS.", ["aws"]],
    ["ContextKeep runs on AWS", ["aws"]],
    ["AWS's primary extraction provider.", ["aws"]],
    ["X’s primary extraction provider.", ["x"]],
    ["The primary extraction provider is S.", ["s"]],
    ["DeepSeek'script", ["script"]],
    ["ContextKeep doesn't run on AWS.", ["not", "aws"]],
    ["ContextKeep won’t deploy next week.", ["not", "next", "week"]],
    ["ContextKeep isn’t running.", ["not"]],
    ["AWS’ll deploy.", ["aws"]],
    ["We’re ready.", ["we", "ready"]],
    ["They've decided.", ["they"]],
    ["I'm X.", ["i", "x"]],
    ["S T RE D LL M VE", ["s", "t", "re", "d", "ll", "m", "ve"]],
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
    "DeepSeek's primary extraction provider.",
    "It’s currently running on the Dell server.",
    "It'll remain the primary provider.",
    "It’d remain the primary provider.",
    "ContextKeep runs on the Dell server.",
    "DeepSeek 4.1 Flash remains the primary AI extraction provider.",
  ])("accepts fixture language and faithful restatements: %s", (text) => {
    expect(fabricated({ text })).toEqual([]);
  });
});
