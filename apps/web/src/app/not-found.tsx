"use client";

import Link from "next/link";
import { Icon } from "./ui-icon";
import { useI18n } from "./locale-provider";

export default function NotFound() {
  const { t } = useI18n();
  return (
    <main id="main" className="shell detail">
      <section className="detail-intro">
        <h1>{t("not_found.title")}</h1>
        <p>{t("not_found.body")}</p>
        <Link className="button primary" href="/#browse">{t("not_found.browse")} <Icon name="arrow" /></Link>
      </section>
    </main>
  );
}
