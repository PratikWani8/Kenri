import { buildDeadlineICS } from "../../../../packages/packet/ics.mjs";
import { buildPrintablePacketHtml } from "../../../../packages/packet/pdf_export.mjs";
import type { LiveProgram } from "./cloud-programs";

type Translate = (key: string) => string;

export const REMINDER_DAYS_BEFORE = [7, 1] as const;

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// buildDeadlineICS ends an all-day event on the next day, which must still have
// a four-digit year.
const LAST_REMINDER_DATE = "9999-12-30";

/** The device's calendar date, which is what an all-day event is shown in. */
export function localToday(now: Date = new Date()): string {
  return [
    String(now.getFullYear()).padStart(4, "0"),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

/**
 * Alarms for a review date that are still ahead of today. An alarm fires at the
 * start of its day, so one due today has already passed. When only the review
 * day itself is left, the alarm moves to that day. An empty list means no
 * useful reminder can be offered.
 */
export function upcomingReminderDays(reviewDate: string | null, today: string): number[] {
  if (!reviewDate || !/^\d{4}-\d{2}-\d{2}$/.test(reviewDate) || reviewDate > LAST_REMINDER_DATE) return [];
  const review = new Date(`${reviewDate}T00:00:00Z`);
  // Reject dates that do not exist, such as 2026-02-31.
  if (Number.isNaN(review.getTime()) || review.toISOString().slice(0, 10) !== reviewDate) return [];
  const daysUntil = (review.getTime() - Date.parse(`${today}T00:00:00Z`)) / 86_400_000;
  if (!(daysUntil > 0)) return [];
  const days = REMINDER_DAYS_BEFORE.filter((before) => before < daysUntil);
  return days.length > 0 ? days : [0];
}

/** Documents the authority verifies, from the listing's published rulepack. */
export function verificationDocuments(program: Pick<LiveProgram, "rulepack_spec">): { id: string; label: string }[] {
  const criteria = program.rulepack_spec?.criteria;
  if (!Array.isArray(criteria)) return [];
  return criteria
    .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.kind === "verify")
    .map((item) => ({
      id: item.id,
      label: trimmed(item.label) || trimmed(item.description) || item.id.replace(/[_-]+/g, " "),
    }));
}

/** Download name built from the public listing slug or id. */
export function exportFilename(program: Pick<LiveProgram, "id" | "slug">, suffix: string): string {
  const name = (program.slug || program.id).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return `kenri-${name || "program"}-${suffix}`;
}

/**
 * Printable summary of a published listing. It takes only the listing, never a
 * decision: an outcome reveals something about the person, and the decision
 * digest is computed over their answers, so a guessable answer could be
 * recovered from it.
 */
export function buildProgramSummaryHtml(
  program: LiveProgram,
  { t, lang, dir }: { t: Translate; lang: string; dir: "ltr" | "rtl" },
): string {
  const id = trimmed(program.rulepack_spec?.id);
  const version = trimmed(program.rulepack_spec?.version);
  return buildPrintablePacketHtml(
    { scheme_id: version && id ? `${id}@${version}` : id, verify: verificationDocuments(program) },
    {
      title: program.title,
      authority: program.authority,
      description: program.description,
      official_url: program.source,
    },
    {
      lang,
      dir,
      labels: {
        documentTitle: t("detail.checklist_eyebrow"),
        scheme: t("detail.rulepack_ref_label"),
        officialSource: t("detail.source_url_label"),
        checklist: t("detail.required_docs_heading"),
        noDocuments: t("detail.default_doc_note"),
        note: t("detail.print_privacy_note"),
      },
    },
  );
}

/** Calendar reminder to re-check the listing on its published review date. */
export function buildReviewReminderIcs(
  program: LiveProgram,
  reviewDate: string,
  { t, reminderDaysBefore, now = new Date() }: { t: Translate; reminderDaysBefore: readonly number[]; now?: Date },
): string {
  return buildDeadlineICS({
    uid: `review-${program.id}@kenri`,
    summary: `${t("exports.reminder_title")}: ${program.title}`,
    description: `${t("exports.reminder_body")}\n${program.authority}`,
    dateISO: reviewDate,
    reminderDaysBefore,
    dtStamp: now,
    url: program.source,
  });
}
