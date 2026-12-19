
"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { displayDate } from "../../../lib/programs";
import {
  fetchLiveProgramById,
  saveProgramHref,
  toCheckFromLive,
  workspaceKey,
  type LiveProgram,
} from "../../../lib/cloud-programs";

import { CategoryIcon, Icon } from "../../ui-icon";
import { useI18n } from "../../locale-provider";
import { EligibilityCheck } from "./eligibility-check";

export default function ProgramDetailPage() {
  const { t } = useI18n();
  const [program, setProgram] = useState<LiveProgram | null>();
  const [error, setError] = useState("");
  const [returnHref, setReturnHref] = useState("/#browse");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);

    // Restore the catalog URL containing the user's filters.
    const requestedReturn = params.get("returnTo");

    if (requestedReturn) {
      try {
        const returnUrl = new URL(
          requestedReturn,
          window.location.origin
        );

        if (
          returnUrl.origin === window.location.origin &&
          returnUrl.pathname === "/" &&
          returnUrl.hash === "#browse"
        ) {
          setReturnHref(
            `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`
          );
        }
      } catch {
        // Keep the default catalog URL when the return URL is invalid.
      }
    }

    const id = params.get("id") ?? params.get("slug") ?? "";

    if (!id) {
      setProgram(null);
      return;
    }

    let active = true;

    void fetchLiveProgramById(id)
      .then((row) => {
        if (active) setProgram(row);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });

    return () => {
      active = false;
    };
  }, []);

  if (program === undefined && !error) {
    return (
      <main id="main" className="shell detail">
        <Link className="back-link" href={returnHref}>
          <Icon name="back" /> {t("detail.back")}
        </Link>

        <p role="status">{t("detail.loading")}</p>
      </main>
    );
  }

  if (error || !program) {
    return (
      <main id="main" className="shell detail">
        <Link className="back-link" href={returnHref}>
          <Icon name="back" /> {t("detail.back")}
        </Link>

        <section className="panel">
          <h1>{t("detail.not_found")}</h1>
          <p>
            {error ||
              "This listing may have been withdrawn or the link is incomplete."}
          </p>
        </section>
      </main>
    );
  }

  const check = toCheckFromLive(program);

  return (
    <main id="main" className="shell detail">
      <Link className="back-link" href={returnHref}>
        <Icon name="back" /> {t("detail.back")}
      </Link>

      <section className="detail-intro">
        <div className="detail-meta">
          <CategoryIcon category={program.category} />

          <p className="eyebrow">
            {program.region} <span aria-hidden="true">·</span>{" "}
            {program.category} <span aria-hidden="true">·</span>{" "}
            {program.authority}
          </p>
        </div>

        <h1>{program.title}</h1>

        <p>{program.description}</p>

        <p className="source-date">
          Published{" "}
          <time dateTime={program.published_at.slice(0, 10)}>
            {displayDate(program.published_at.slice(0, 10))}
          </time>

          {check
            ? ` · ${Object.keys(check.questions).length} local check questions · Rulepack ${check.id}`
            : " · Official guidance link"}
        </p>

        {workspaceKey && (
          <Link
            className="button secondary detail-save"
            href={saveProgramHref(`published-${program.id}`)}
            prefetch={false}
          >
            {t("catalog.save_for_later")}
          </Link>
        )}
      </section>

      <div className={check ? "detail-grid" : "detail-grid guidance-only"}>
        {check && (
          <EligibilityCheck
            key={program.id}
            vaultId={program.id}
            program={program.slug ?? program.id}
            check={check}
            inlineRulepack={program.rulepack_spec}
          />
        )}

        <aside
          className="panel guidance"
          aria-labelledby="guidance-heading"
        >
          <span className="guidance-icon">
            <Icon name="book" />
          </span>

          <h2 id="guidance-heading">{t("detail.official_guidance")}</h2>

          {check && <p>{check.scope}</p>}

          <p>
            {check?.next ??
              `Use ${program.authority} to check up-to-date requirements and how to get support.`}
          </p>

          <a
            className="official-link"
            href={program.source}
            rel="noreferrer"
          >
            Read the guidance from {program.authority}{" "}
            <Icon name="external" />
          </a>

          <p className="source-date">
            Published{" "}
            <time dateTime={program.published_at.slice(0, 10)}>
              {displayDate(program.published_at.slice(0, 10))}
            </time>
          </p>
        </aside>
      </div>
    </main>
  );
}
