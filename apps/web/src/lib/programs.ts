export interface Question {
  label: string;
  hint?: string;
  min?: number;
  max?: number;
  /** Optional display labels for `enum` answers, keyed by value. */
  options?: Record<string, string>;
}

export interface Check {
  id: string;
  scope: string;
  next: string;
  questions: Record<string, Question | undefined>;
  criteria: Record<string, string | undefined>;
}

export interface Program {
  slug: string;
  title: string;
  region: string;
  category: string;
  categories?: readonly string[];
  authority: string;
  description: string;
  source: string;
  sourceChecked: string;
  apply?: string;
  check?: Check;
}

// All directory listings load dynamically from Supabase (`workspace_live_programs`).
export const programs: readonly Program[] = [];
export const updates: ReadonlyArray<{ title: string; region: string; summary: string; date: string; source: string }> = [];

export function displayDate(date: string, locale?: string) {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return date;
  }
  const tag = typeof locale === "string" && locale.trim() ? locale.trim() : "en-GB";
  try {
    return new Intl.DateTimeFormat(tag, {
      day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
    }).format(parsed);
  } catch {
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
    }).format(parsed);
  }
}
