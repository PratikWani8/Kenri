import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { SUPPORTED_LOCALES, createTranslator, getLocaleDirection } from "../src/lib/i18n.ts";
import {
  buildProgramSummaryHtml,
  buildReviewReminderIcs,
  exportFilename,
  localToday,
  upcomingReminderDays,
  verificationDocuments,
} from "../src/lib/program-exports.ts";

const t = createTranslator("en");
const program = {
  id: "0b7e", slug: "Help/To Save", title: "Help <to> Save", region: "Example", category: "Savings",
  authority: "Example Authority", description: "Savings support.", source: "https://example.gov/save",
  published_at: "2026-01-01T00:00:00Z",
  rulepack_spec: {
    id: "ex.save", version: "1.0.0",
    criteria: [
      { id: "income", kind: "require", description: "Income limit" },
      { id: "photo_id", kind: "verify" },
      { id: "address", kind: "verify", label: "Proof of address" },
      { id: "letter", kind: "verify", description: "Award letter" },
      null,
    ],
  },
};

test("verificationDocuments lists only verify criteria with readable labels", () => {
  assert.deepEqual(verificationDocuments(program), [
    { id: "photo_id", label: "photo id" },
    { id: "address", label: "Proof of address" },
    { id: "letter", label: "Award letter" },
  ]);
  assert.deepEqual(verificationDocuments({}), []);
});

test("summary contains listing metadata but nothing from a check", () => {
  // Extra state a caller might attach must not reach the file.
  const html = buildProgramSummaryHtml(
    { ...program, answers: { income: 48213 }, outcome: "ineligible", decision_digest: "feedbeef" },
    { t, lang: "en", dir: "ltr" },
  );
  assert.match(html, /Help &lt;to&gt; Save/);
  assert.match(html, /ex\.save@1\.0\.0/);
  assert.match(html, /Proof of address/);
  assert.match(html, /https:\/\/example\.gov\/save/);
  assert.doesNotMatch(html, /48213|ineligible|feedbeef|Outcome|digest/i);
});

test("summary is localized and works for guidance-only listings", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const tr = createTranslator(locale);
    const dir = getLocaleDirection(locale);
    const html = buildProgramSummaryHtml({ ...program, rulepack_spec: undefined }, { t: tr, lang: locale, dir });
    assert.ok(html.includes(`<html lang="${locale}" dir="${dir}">`));
    assert.ok(html.includes(tr("detail.default_doc_note")));
    assert.ok(!html.includes("undefined"));
  }
});

test("review reminder has 7-day and 1-day alarms and a real creation stamp", () => {
  const ics = buildReviewReminderIcs(program, "2027-03-01", { t, reminderDaysBefore: [7, 1], now: new Date("2026-12-25T10:20:30Z") });
  assert.match(ics, /DTSTART;VALUE=DATE:20270301/);
  assert.match(ics, /DTSTAMP:20261225T102030Z/);
  assert.deepEqual(ics.match(/TRIGGER:\S+/g), ["TRIGGER:-P7D", "TRIGGER:-P1D"]);
  assert.match(ics, /URL:https:\/\/example\.gov\/save/);
  assert.match(ics, /UID:review-0b7e@kenri/);
});

test("reminders are offered only while an alarm is still ahead", () => {
  const today = "2026-12-25";
  for (const [date, expected] of [
    ["2027-03-01", [7, 1]],
    ["2027-01-02", [7, 1]],
    ["2027-01-01", [1]], // the 7-day alarm was at the start of today
    ["2026-12-27", [1]],
    ["2026-12-26", [0]],
    ["2026-12-25", []],
    ["2026-12-24", []],
    ["9999-12-30", [7, 1]],
    ["9999-12-31", []], // no representable end date
    ["2027-02-31", []],
    ["soon", []],
    [null, []],
  ]) {
    assert.deepEqual(upcomingReminderDays(date, today), expected, String(date));
  }
  assert.doesNotThrow(() => buildReviewReminderIcs(program, "9999-12-30", { t, reminderDaysBefore: [7, 1] }));
  assert.equal(localToday(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("export filenames are safe", () => {
  assert.equal(exportFilename(program, "summary.html"), "kenri-help-to-save-summary.html");
  assert.equal(exportFilename({ id: "0b7e", slug: null }, "review.ics"), "kenri-0b7e-review.ics");
  assert.equal(exportFilename({ id: "x", slug: "../.." }, "review.ics"), "kenri-program-review.ics");
});

test("export controls are wired in without network, storage or decision access", () => {
  for (const file of ["programs/detail/page.tsx", "workspace/workspace-account.tsx"]) {
    assert.match(fs.readFileSync(`apps/web/src/app/${file}`, "utf8"), /<ProgramExportButtons program=/, file);
  }
  for (const file of ["app/program-export-buttons.tsx", "lib/program-exports.ts"]) {
    const src = fs.readFileSync(`apps/web/src/${file}`, "utf8");
    assert.doesNotMatch(src, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(|localStorage|sessionStorage|indexedDB|FormData|WasmDecision/, file);
  }
});
