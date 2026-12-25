"use client";

import { useEffect, useState } from "react";
import type { LiveProgram } from "../lib/cloud-programs";
import { triggerBlobDownload } from "../lib/download";
import { resolveReviewDate } from "../lib/freshness";
import {
  buildProgramSummaryHtml,
  buildReviewReminderIcs,
  exportFilename,
  localToday,
  upcomingReminderDays,
} from "../lib/program-exports";
import { useI18n } from "./locale-provider";

const DAY_CHECK_MS = 60_000;

/** Today's local date, kept current in a tab that stays open past midnight. */
function useToday(): [string, () => void] {
  const [today, setToday] = useState(() => localToday());
  useEffect(() => {
    const refresh = () => setToday(localToday());
    const timer = setInterval(refresh, DAY_CHECK_MS);
    // Timers pause in background tabs and during sleep.
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return [today, () => setToday(localToday())];
}

/** Explains a missing reminder button. */
export function ReminderUnavailableNotice({ program }: { program: LiveProgram }) {
  const { t } = useI18n();
  const [today] = useToday();
  if (upcomingReminderDays(resolveReviewDate(program), today).length > 0) return null;
  return <p className="muted no-print">{t("exports.no_review_date")}</p>;
}

export function ProgramExportButtons({ program }: { program: LiveProgram }) {
  const { locale, dir, t } = useI18n();
  const [today, refreshToday] = useToday();
  const reviewDate = resolveReviewDate(program);

  function downloadReminder() {
    // The day may have changed since the last render.
    const reminderDaysBefore = upcomingReminderDays(reviewDate, localToday());
    if (!reviewDate || reminderDaysBefore.length === 0) {
      refreshToday();
      return;
    }
    triggerBlobDownload(
      exportFilename(program, "review.ics"),
      "text/calendar;charset=utf-8",
      buildReviewReminderIcs(program, reviewDate, { t, reminderDaysBefore }),
    );
  }

  return (
    <>
      <button
        type="button"
        className="secondary"
        aria-label={`${t("exports.download_summary")}: ${program.title}`}
        onClick={() => triggerBlobDownload(
          exportFilename(program, "summary.html"),
          "text/html;charset=utf-8",
          buildProgramSummaryHtml(program, { t, lang: locale, dir }),
        )}
      >
        {t("exports.download_summary")}
      </button>
      {upcomingReminderDays(reviewDate, today).length > 0 && (
        <button
          type="button"
          className="secondary"
          aria-label={`${t("exports.add_reminder")}: ${program.title}`}
          onClick={downloadReminder}
        >
          {t("exports.add_reminder")}
        </button>
      )}
    </>
  );
}
