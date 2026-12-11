import assert from "node:assert/strict";
import { test } from "node:test";
import { detectWindowKind, parseTooltipSummary, parseWindowLabel } from "./popover-anchor.ts";

test("detects localized and English 5h/weekly window labels", () => {
  assert.equal(detectWindowKind("5 часов"), "5h");
  assert.equal(detectWindowKind("5h"), "5h");
  assert.equal(detectWindowKind("Five-hour limit"), "5h");
  assert.equal(detectWindowKind("Неделя"), "weekly");
  assert.equal(detectWindowKind("Weekly limit"), "weekly");
  assert.equal(detectWindowKind("7d"), "weekly");
  assert.equal(detectWindowKind("Daily"), null);
});

test("parses flat native BB Antigravity window labels into canonical groups", () => {
  assert.deepEqual(parseWindowLabel("Weekly · Gemini"), {
    group: "Gemini Models",
    window: "weekly",
  });
  assert.deepEqual(parseWindowLabel("Five-hour limit · Gemini"), {
    group: "Gemini Models",
    window: "5h",
  });
  assert.deepEqual(parseWindowLabel("Weekly · Claude and GPT"), {
    group: "Claude and GPT models",
    window: "weekly",
  });
  assert.deepEqual(parseWindowLabel("Five-hour limit · Claude and GPT"), {
    group: "Claude and GPT models",
    window: "5h",
  });
  assert.deepEqual(parseWindowLabel("Gemini Models: Weekly Limit"), {
    group: "Gemini Models",
    window: "weekly",
  });
});

test("parses group and window kind from Antigravity tooltip summary line", () => {
  assert.deepEqual(
    parseTooltipSummary("Gemini Models · 5 часов — осталось 66%"),
    { group: "Gemini Models", window: "5h" },
  );
  assert.deepEqual(
    parseTooltipSummary("Gemini Models · Неделя — осталось 70%"),
    { group: "Gemini Models", window: "weekly" },
  );
  assert.deepEqual(
    parseTooltipSummary("Five-hour limit · Gemini — осталось 99%"),
    { group: "Gemini Models", window: "5h" },
  );
  assert.equal(parseTooltipSummary("Лимит недоступен"), null);
});
