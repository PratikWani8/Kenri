import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const DEFAULT_FETCH_TIMEOUT_MS = 15000;
const MAX_SOURCE_LENGTH = 800;

const PRIVATE_OR_LOCAL_IPV4 = /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/;
const PRIVATE_OR_LOCAL_IPV6 = /^(?:::1|::|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

export function isDisallowedHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  if (!host.includes(".") && !host.includes(":")) return true;
  if (PRIVATE_OR_LOCAL_IPV4.test(host) || PRIVATE_OR_LOCAL_IPV6.test(host)) return true;
  return false;
}

/**
 * Validate an official HTTPS URL for outbound fetches while preserving the original
 * pathname (including any trailing slash so redirect: "error" does not fail on 301s).
 */
export function validateOfficialFetchUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new Error("Official URL must be a string.");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("Official URL must not be empty or contain whitespace.");
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid official URL: ${trimmed}`);
  }

  if (url.protocol !== "https:") {
    throw new Error(`Official URL must use https:// (received ${url.protocol || "unknown"}).`);
  }
  if (url.username || url.password) {
    throw new Error("Official URL must not include embedded credentials.");
  }
  if (isDisallowedHost(url.hostname)) {
    throw new Error(`Official URL host is not an allowed public domain: ${url.hostname}`);
  }

  const host = url.hostname.toLowerCase();
  if (url.port) {
    throw new Error("Official URL must not specify a custom port.");
  }
  // Ensure hostname ends with an alphabetic TLD matching PostgreSQL source constraint.
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(host)) {
    throw new Error(`Official URL host is invalid: ${host}`);
  }

  if (url.href.length > MAX_SOURCE_LENGTH) {
    throw new Error("Official URL exceeds length limit.");
  }
  return url.href;
}

/**
 * Validate and normalize an official HTTPS URL to match `workspace_imports_source_check`.
 * Rejects non-HTTPS schemes, embedded credentials, local/private hosts, trailing slashes, and >800 chars.
 */
export function validateOfficialHttpsUrl(rawUrl) {
  const fetchUrl = validateOfficialFetchUrl(rawUrl);
  const url = new URL(fetchUrl);
  const host = url.hostname.toLowerCase();
  const cleanPath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const normalized = `https://${host}${cleanPath}${url.search}${url.hash}`;
  if (normalized.length > MAX_SOURCE_LENGTH || /\/([?#]|$)/.test(normalized)) {
    throw new Error("Official URL exceeds length limit or ends with a trailing slash.");
  }
  return normalized;
}

const PORTAL_METADATA_RULES = [
  [(host) => host === "gov.uk" || host.endsWith(".gov.uk"), { authority: "GOV.UK", region: "United Kingdom" }],
  [(host) => host === "data.gov" || host.endsWith(".data.gov"), { authority: "Data.gov", region: "United States" }],
  [(host) => host === "benefits.gov" || host.endsWith(".benefits.gov"), { authority: "Benefits.gov", region: "United States" }],
  [(host) => host.endsWith(".gov"), { authority: null, region: "United States" }],
  [(host) => host === "canada.ca" || host.endsWith(".canada.ca") || host.endsWith(".gc.ca"), { authority: "Government of Canada", region: "Canada" }],
  [(host) => host === "scholarships.gov.in" || host.endsWith(".scholarships.gov.in"), { authority: "National Scholarship Portal (India)", region: "India" }],
  [(host) => host === "myscheme.gov.in" || host.endsWith(".myscheme.gov.in"), { authority: "MyScheme (Government of India)", region: "India" }],
  [(host) => host === "gov.in" || host.endsWith(".gov.in") || host.endsWith(".nic.in"), { authority: "Government of India", region: "India" }],
  [(host) => host === "data.europa.eu", { authority: "data.europa.eu", region: "European Union" }],
  [(host) => host === "europa.eu" || host.endsWith(".europa.eu"), { authority: "European Union", region: "European Union" }],
  [(host) => host.endsWith(".gov.au"), { authority: "Australian Government", region: "Australia" }],
  [(host) => host.endsWith(".gov.sg"), { authority: "Singapore Government", region: "Singapore" }],
  [(host) => host === "gov.za" || host.endsWith(".gov.za"), { authority: "South African Government", region: "South Africa" }],
  [(host) => host.endsWith(".gov.br"), { authority: "Governo Federal do Brasil", region: "Brazil" }],
  [(host) => host.endsWith(".gob.mx"), { authority: "Gobierno de México", region: "Mexico" }],
  [(host) => host.endsWith(".go.ke"), { authority: "Government of Kenya", region: "Kenya" }],
  [(host) => host.endsWith(".gov.ph"), { authority: "Philippine Government", region: "Philippines" }],
  [(host) => host.endsWith(".go.jp"), { authority: "Government of Japan", region: "Japan" }],
  [(host) => host.endsWith(".govt.nz"), { authority: "New Zealand Government", region: "New Zealand" }],
  [(host) => host.endsWith(".gov.ng"), { authority: "Federal Government of Nigeria", region: "Nigeria" }],
  [(host) => host.endsWith(".gouv.fr"), { authority: "Gouvernement français", region: "France" }],
  [(host) => host.endsWith(".bund.de"), { authority: "Bundesregierung", region: "Germany" }],
];

export function inferAuthorityAndJurisdiction(sourceUrl) {
  try {
    const host = new URL(sourceUrl).hostname.toLowerCase();
    for (const [matches, meta] of PORTAL_METADATA_RULES) {
      if (matches(host)) {
        return {
          authority: meta.authority || host,
          region: meta.region,
          jurisdiction: meta.region,
        };
      }
    }
  } catch {
    // Fall back cleanly below.
  }
  return { authority: "Official Agency", region: "Global", jurisdiction: "Global" };
}

function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&(amp|lt|gt|quot|apos);/g, (m, name) => ({
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    }[name] || m));
}

function stripMarkup(text) {
  return decodeXmlEntities(text)
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const XML_NS = "(?:[a-z_][\\w.-]*:)?";

function firstTagText(block, tagNames) {
  for (const tag of tagNames) {
    const match = block.match(new RegExp(`<${XML_NS}${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${XML_NS}${tag}>`, "i"));
    if (match && match[1].trim()) return stripMarkup(match[1]);
  }
  return "";
}

function extractCategories(block) {
  const categories = [];
  const matches = block.matchAll(
    new RegExp(`<${XML_NS}category\\b([^>]*)>([\\s\\S]*?)<\\/${XML_NS}category>|<${XML_NS}category\\b([^/>]*)\\/>`, "gi"),
  );
  for (const match of matches) {
    const attrs = match[1] || match[3] || "";
    const termMatch = attrs.match(/\bterm=["']([^"']+)["']/i);
    const value = stripMarkup(termMatch ? termMatch[1] : match[2] || "");
    if (value && !categories.includes(value)) categories.push(value);
  }
  return categories;
}

function extractAtomOrRssLink(block) {
  const linkTags = [...block.matchAll(new RegExp(`<${XML_NS}link\\b([^>]*)?(?:\\/>|>([\\s\\S]*?)<\\/${XML_NS}link>)`, "gi"))];
  let fallbackHref = "";
  for (const [, attrs = "", inner = ""] of linkTags) {
    const trimmedInner = decodeXmlEntities(inner).trim();
    if (trimmedInner && /^https?:\/\//i.test(trimmedInner)) {
      return trimmedInner;
    }
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = decodeXmlEntities(hrefMatch[1]).trim();
    const relMatch = attrs.match(/\brel=["']([^"']+)["']/i);
    const rel = relMatch ? relMatch[1].toLowerCase() : "";
    if (!rel || rel === "alternate") {
      return href;
    }
    if (rel !== "self" && !fallbackHref) fallbackHref = href;
  }
  return fallbackHref;
}

function toSafeSlug(prefix, source, fallbackTitle) {
  const url = new URL(source);
  const pathPart = `${url.hostname}${url.pathname}${url.search}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const titlePart = String(fallbackTitle || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const raw = `${prefix}-${pathPart || titlePart || "program"}`.replace(/-+/g, "-").replace(/^-|-$/g, "");
  return raw.slice(0, 80).replace(/-+$/g, "") || "imported-program";
}

function clampField(value, maxLength) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength).trim();
}

export function normalizeProgramRecord(raw, defaults, checkedOn) {
  if (!raw || typeof raw !== "object") return null;

  let source;
  try {
    source = validateOfficialHttpsUrl(raw.source || raw.url || raw.link || "");
  } catch {
    return null;
  }

  const title = clampField(raw.title, 150);
  const description = clampField(raw.description, 700);
  if (title.length < 3 || description.length < 15) return null;

  const inferred = inferAuthorityAndJurisdiction(source);
  const rawCategories = Array.isArray(raw.categories)
    ? raw.categories.map((c) => clampField(c, 60)).filter((c) => c.length >= 2)
    : [];
  const primaryCategory = clampField(raw.category || rawCategories[0] || defaults.category || "Public support", 60);
  if (primaryCategory.length < 2) return null;

  const categories = [...new Set([primaryCategory, ...rawCategories])];
  const region = clampField(raw.region || defaults.region || inferred.region, 60);
  const authority = clampField(raw.authority || defaults.authority || inferred.authority, 100);
  const jurisdiction = clampField(raw.jurisdiction || defaults.jurisdiction || region || inferred.jurisdiction, 60);
  if (region.length < 2 || authority.length < 2 || jurisdiction.length < 2) return null;

  return {
    slug: raw.slug || toSafeSlug(defaults.slugPrefix || "intl", source, title),
    title,
    region,
    category: primaryCategory,
    categories,
    authority,
    jurisdiction,
    description,
    source,
    sourceChecked: checkedOn,
  };
}

function curatedSourceKey(source) {
  try {
    const normalized = validateOfficialHttpsUrl(source);
    const url = new URL(normalized);
    if (url.origin === GOVUK_ORIGIN) {
      const firstSegment = url.pathname.split("/").filter(Boolean)[0] || "";
      return firstSegment ? `${GOVUK_ORIGIN}/${firstSegment}` : GOVUK_ORIGIN;
    }
    return normalized;
  } catch {
    return String(source || "").trim();
  }
}

export function mergeImportedPrograms(records, curated, checkedOn) {
  const curatedSources = new Set(
    (curated || []).map(({ source }) => curatedSourceKey(source)),
  );
  const curatedSlugs = new Set((curated || []).map(({ slug }) => slug));

  const bySource = new Map();
  const seenSlugs = new Set(curatedSlugs);

  for (const record of records) {
    if (!record || curatedSources.has(record.source)) continue;
    const existing = bySource.get(record.source);
    if (existing) {
      for (const cat of record.categories || [record.category]) {
        if (cat && !existing.categories.includes(cat)) existing.categories.push(cat);
      }
      continue;
    }
    if (seenSlugs.has(record.slug)) {
      let suffix = 2;
      while (seenSlugs.has(`${record.slug.slice(0, 74)}-${suffix}`)) suffix += 1;
      record.slug = `${record.slug.slice(0, 74)}-${suffix}`;
    }
    seenSlugs.add(record.slug);
    bySource.set(record.source, {
      ...record,
      sourceChecked: record.sourceChecked || checkedOn,
    });
  }

  return [...bySource.values()].sort((a, b) => a.slug.localeCompare(b.slug, "en"));
}

export function parseRssOrAtomFeed(xmlText, defaults = {}, checkedOn = new Date().toISOString().slice(0, 10)) {
  const text = String(xmlText || "");
  const isAtom = new RegExp(`<${XML_NS}feed\\b`, "i").test(text) && new RegExp(`<${XML_NS}entry\\b`, "i").test(text);
  const itemPattern = isAtom
    ? new RegExp(`<${XML_NS}entry\\b[\\s\\S]*?<\\/${XML_NS}entry>`, "gi")
    : new RegExp(`<${XML_NS}item\\b[\\s\\S]*?<\\/${XML_NS}item>`, "gi");
  const entries = [];

  for (const [block] of text.matchAll(itemPattern)) {
    const title = firstTagText(block, ["title"]);
    const link = extractAtomOrRssLink(block);
    const description = firstTagText(block, ["description", "summary", "content", "subtitle"]);
    const categories = extractCategories(block);
    const normalized = normalizeProgramRecord(
      {
        title,
        description,
        source: link,
        category: categories[0] || defaults.category || "Public support",
        categories,
        region: defaults.region,
        authority: defaults.authority,
        jurisdiction: defaults.jurisdiction,
      },
      defaults,
      checkedOn,
    );
    if (normalized) entries.push(normalized);
  }
  return entries;
}

function localizedText(value) {
  if (typeof value === "string") return stripMarkup(value);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const en = value.en || value.en_US || value.en_GB;
    if (typeof en === "string") return stripMarkup(en);
    const first = Object.values(value).find((v) => typeof v === "string");
    if (typeof first === "string") return stripMarkup(first);
  }
  return "";
}

function extractJsonItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.result?.results)) return payload.result.results;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.programs)) return payload.programs;
  if (Array.isArray(payload.schemes)) return payload.schemes;
  if (Array.isArray(payload.entries)) return payload.entries;
  return [];
}

function pickHttpsCandidateUrl(item, datasetBaseUrl) {
  const direct = [
    item.source,
    item.url,
    item.landing_page,
    item.landingPage,
    item.link,
    item.homepage,
    item.access_url,
    Array.isArray(item.resources) ? item.resources.find((r) => typeof r?.url === "string")?.url : undefined,
  ];
  for (const candidate of direct) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    try {
      return validateOfficialHttpsUrl(candidate);
    } catch {
      // Check next candidate field.
    }
  }
  if (datasetBaseUrl && typeof item.name === "string" && /^[a-z0-9._-]+$/i.test(item.name.trim())) {
    try {
      return validateOfficialHttpsUrl(`${datasetBaseUrl.replace(/\/+$/, "")}/${item.name.trim()}`);
    } catch {
      return "";
    }
  }
  if (datasetBaseUrl && typeof item.id === "string" && /^[a-z0-9._-]+$/i.test(item.id.trim())) {
    try {
      return validateOfficialHttpsUrl(`${datasetBaseUrl.replace(/\/+$/, "")}/${item.id.trim()}`);
    } catch {
      return "";
    }
  }
  return "";
}

function unwrapJsonApiFields(item) {
  const attrs = item.attributes && typeof item.attributes === "object" && !Array.isArray(item.attributes)
    ? item.attributes
    : {};
  const merged = { ...attrs };
  for (const [key, value] of Object.entries(item)) {
    if (value !== null && value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

export function parseJsonApiFeed(payload, defaults = {}, checkedOn = new Date().toISOString().slice(0, 10)) {
  const items = extractJsonItems(payload);
  const entries = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const fields = unwrapJsonApiFields(item);
    const source = pickHttpsCandidateUrl(fields, defaults.datasetBaseUrl);
    if (!source) continue;

    const title = localizedText(fields.title || fields.name || fields.schemeName || fields.label);
    const description = localizedText(fields.description || fields.notes || fields.summary || fields.details);

    let category = localizedText(fields.category || fields.topic);
    const categories = [];
    if (Array.isArray(fields.categories)) {
      for (const c of fields.categories) {
        const text = typeof c === "string" ? c : localizedText(c?.label || c?.title || c?.id);
        if (text && !categories.includes(text)) categories.push(text);
      }
    } else if (Array.isArray(fields.groups)) {
      for (const g of fields.groups) {
        const text = localizedText(g?.title || g?.display_name || g?.name);
        if (text && !categories.includes(text)) categories.push(text);
      }
    }
    if (!category && categories.length > 0) category = categories[0];

    const authority = localizedText(
      fields.authority ||
      fields.ministry ||
      fields.publisher?.name ||
      fields.organization?.title ||
      fields.organization?.name,
    ) || defaults.authority;

    const normalized = normalizeProgramRecord(
      {
        title,
        description,
        source,
        category: category || defaults.category || "Public support",
        categories,
        region: localizedText(fields.region) || defaults.region,
        authority,
        jurisdiction: localizedText(fields.jurisdiction) || defaults.jurisdiction,
      },
      defaults,
      checkedOn,
    );
    if (normalized) entries.push(normalized);
  }
  return entries;
}

export async function fetchOfficialText(url, { accept = "application/json", fetchImpl = globalThis.fetch } = {}) {
  const safeUrl = validateOfficialFetchUrl(url);
  const response = await fetchImpl(safeUrl, {
    headers: { Accept: accept },
    signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error(`Feed ${safeUrl} returned HTTP ${response.status}`);
  }
  return await response.text();
}

const GOVUK_ORIGIN = "https://www.gov.uk";
const GOVUK_PAGE_SIZE = 100;
const GOVUK_TOPICS = [
  ["families", "Families"],
  ["disability", "Disability"],
  ["help-for-carers", "Carers"],
  ["looking-for-work", "Work"],
  ["unable-to-work", "Work"],
  ["low-income", "Income & savings"],
  ["bereavement", "Bereavement"],
];

export function toGovUkPrograms(batches, curated, checkedOn) {
  const records = [];
  for (const [category, results] of batches) {
    for (const item of results) {
      const { link, title, description, content_store_document_type: type } = item;
      if (
        type !== "guide" ||
        typeof link !== "string" ||
        !/^\/[a-z0-9][a-z0-9-]*$/.test(link) ||
        typeof title !== "string" ||
        !title.trim() ||
        typeof description !== "string" ||
        !description.trim()
      ) {
        continue;
      }
      const normalized = normalizeProgramRecord(
        {
          slug: `govuk-${link.slice(1)}`,
          title,
          description,
          source: GOVUK_ORIGIN + link,
          category,
          categories: [category],
          region: "United Kingdom",
          authority: "GOV.UK",
          jurisdiction: "United Kingdom",
        },
        { slugPrefix: "govuk" },
        checkedOn,
      );
      if (normalized) records.push(normalized);
    }
  }
  return mergeImportedPrograms(records, curated, checkedOn);
}

async function fetchGovUkTopic(topic, fetchImpl) {
  const entries = [];
  let total;
  do {
    const url = new URL("/api/search.json", GOVUK_ORIGIN);
    url.search = new URLSearchParams({
      filter_mainstream_browse_pages: `benefits/${topic}`,
      fields: "title,description,link,content_store_document_type",
      order: "title",
      count: String(GOVUK_PAGE_SIZE),
      start: String(entries.length),
    }).toString();
    const raw = await fetchOfficialText(url.toString(), { fetchImpl });
    const payload = JSON.parse(raw);
    if (
      !Number.isSafeInteger(payload.total) ||
      payload.total < 1 ||
      (total !== undefined && payload.total !== total) ||
      !Array.isArray(payload.results) ||
      !payload.results.length ||
      entries.length + payload.results.length > payload.total
    ) {
      throw new Error(`Incomplete or inconsistent GOV.UK response for ${topic}`);
    }
    total = payload.total;
    entries.push(...payload.results);
  } while (entries.length < total);
  return entries;
}

function parseAutoFeed(text, defaults, checkedOn) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("<")) {
    return parseRssOrAtomFeed(trimmed, defaults, checkedOn);
  }
  return parseJsonApiFeed(JSON.parse(trimmed), defaults, checkedOn);
}

export const SOURCE_ADAPTERS = {
  govuk: {
    id: "govuk",
    region: "United Kingdom",
    jurisdiction: "United Kingdom",
    authority: "GOV.UK",
    async fetch({ fetchImpl, checkedOn }) {
      const batches = await Promise.all(
        GOVUK_TOPICS.map(async ([topic, category]) => [category, await fetchGovUkTopic(topic, fetchImpl)]),
      );
      return toGovUkPrograms(batches, [], checkedOn);
    },
  },
  datagov: {
    id: "datagov",
    region: "United States",
    jurisdiction: "United States",
    authority: "Data.gov",
    defaultFeedUrl: "https://catalog.data.gov/api/3/action/package_search?q=public+benefits+assistance&rows=25",
    datasetBaseUrl: "https://catalog.data.gov/dataset",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      const target = feedUrl || this.defaultFeedUrl;
      const body = await fetchOfficialText(target, {
        accept: "application/json, application/rss+xml, application/xml, text/xml",
        fetchImpl,
      });
      return parseAutoFeed(
        body,
        {
          slugPrefix: "us-datagov",
          region: region || this.region,
          jurisdiction: jurisdiction || this.jurisdiction,
          authority: authority || this.authority,
          category: category || "Public benefits",
          datasetBaseUrl: this.datasetBaseUrl,
        },
        checkedOn,
      );
    },
  },
  canada: {
    id: "canada",
    region: "Canada",
    jurisdiction: "Canada",
    authority: "Government of Canada",
    defaultFeedUrl: "https://open.canada.ca/data/en/api/3/action/package_search?q=benefits+grants&rows=25",
    datasetBaseUrl: "https://open.canada.ca/data/en/dataset",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      const target = feedUrl || this.defaultFeedUrl;
      const body = await fetchOfficialText(target, {
        accept: "application/json, application/rss+xml, application/xml, text/xml",
        fetchImpl,
      });
      return parseAutoFeed(
        body,
        {
          slugPrefix: "ca-open",
          region: region || this.region,
          jurisdiction: jurisdiction || this.jurisdiction,
          authority: authority || this.authority,
          category: category || "Public benefits",
          datasetBaseUrl: this.datasetBaseUrl,
        },
        checkedOn,
      );
    },
  },
  "india-nsp": {
    id: "india-nsp",
    region: "India",
    jurisdiction: "India",
    authority: "National Scholarship Portal (India)",
    defaultFeedUrl: "https://scholarships.gov.in/public/schemeGuidelines",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      const target = feedUrl || process.env.INDIA_NSP_FEED_URL || this.defaultFeedUrl;
      const body = await fetchOfficialText(target, {
        accept: "application/json, application/rss+xml, application/atom+xml, application/xml, text/xml",
        fetchImpl,
      });
      return parseAutoFeed(
        body,
        {
          slugPrefix: "in-nsp",
          region: region || this.region,
          jurisdiction: jurisdiction || this.jurisdiction,
          authority: authority || this.authority,
          category: category || "Education & scholarships",
        },
        checkedOn,
      );
    },
  },
  eu: {
    id: "eu",
    region: "European Union",
    jurisdiction: "European Union",
    authority: "European Union",
    defaultFeedUrl: "https://data.europa.eu/api/hub/search/search?q=social+benefits+support&filter=dataset&limit=25",
    datasetBaseUrl: "https://data.europa.eu/data/datasets",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      const target = feedUrl || this.defaultFeedUrl;
      const body = await fetchOfficialText(target, {
        accept: "application/json, application/rss+xml, application/atom+xml, application/xml, text/xml",
        fetchImpl,
      });
      return parseAutoFeed(
        body,
        {
          slugPrefix: "eu-europa",
          region: region || this.region,
          jurisdiction: jurisdiction || this.jurisdiction,
          authority: authority || this.authority,
          category: category || "Public support",
          datasetBaseUrl: this.datasetBaseUrl,
        },
        checkedOn,
      );
    },
  },
  rss: {
    id: "rss",
    region: "Global",
    jurisdiction: "Global",
    authority: "Official Agency",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      if (!feedUrl) throw new Error("RSS/Atom adapter requires --feed-url <https://...>.");
      const body = await fetchOfficialText(feedUrl, {
        accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
        fetchImpl,
      });
      const inferred = inferAuthorityAndJurisdiction(validateOfficialHttpsUrl(feedUrl));
      return parseRssOrAtomFeed(
        body,
        {
          slugPrefix: "rss",
          region: region || inferred.region,
          jurisdiction: jurisdiction || region || inferred.jurisdiction,
          authority: authority || inferred.authority,
          category: category || "Public support",
        },
        checkedOn,
      );
    },
  },
  "json-api": {
    id: "json-api",
    region: "Global",
    jurisdiction: "Global",
    authority: "Official Agency",
    async fetch({ feedUrl, fetchImpl, checkedOn, region, authority, jurisdiction, category }) {
      if (!feedUrl) throw new Error("JSON-API adapter requires --feed-url <https://...>.");
      const body = await fetchOfficialText(feedUrl, { accept: "application/json", fetchImpl });
      const inferred = inferAuthorityAndJurisdiction(validateOfficialHttpsUrl(feedUrl));
      return parseJsonApiFeed(
        JSON.parse(body),
        {
          slugPrefix: "json",
          region: region || inferred.region,
          jurisdiction: jurisdiction || region || inferred.jurisdiction,
          authority: authority || inferred.authority,
          category: category || "Public support",
        },
        checkedOn,
      );
    },
  },
};

export function parseCliArgs(args) {
  const options = {
    sources: [],
    feedUrl: "",
    region: "",
    authority: "",
    jurisdiction: "",
    category: "",
    write: false,
    outFile: "",
    continueOnError: false,
    all: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--write") {
      options.write = true;
    } else if (arg === "--all") {
      options.all = true;
    } else if (arg === "--continue-on-error") {
      options.continueOnError = true;
    } else if (arg === "--source" || arg === "--sources") {
      const value = args[++i];
      if (!value) throw new Error(`Missing value after ${arg}`);
      options.sources.push(...value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    } else if (arg === "--feed-url") {
      options.feedUrl = args[++i] || "";
      if (!options.feedUrl) throw new Error("Missing value after --feed-url");
    } else if (arg === "--region") {
      options.region = args[++i] || "";
    } else if (arg === "--authority") {
      options.authority = args[++i] || "";
    } else if (arg === "--jurisdiction") {
      options.jurisdiction = args[++i] || "";
    } else if (arg === "--category") {
      options.category = args[++i] || "";
    } else if (arg === "--out") {
      options.outFile = args[++i] || "";
      if (!options.outFile) throw new Error("Missing value after --out");
    } else {
      throw new Error(
        "Usage: node scripts/import-official-programs.mjs [--sources govuk,datagov,canada,india-nsp,eu | --all] [--feed-url https://...] [--region NAME] [--authority NAME] [--jurisdiction NAME] [--category NAME] [--continue-on-error] [--write | --out path]",
      );
    }
  }

  if (options.all) {
    options.sources = ["govuk", "datagov", "canada", "india-nsp", "eu"];
  } else if (options.sources.length === 0) {
    options.sources = ["govuk"];
  }

  for (const id of options.sources) {
    if (!Object.hasOwn(SOURCE_ADAPTERS, id)) {
      throw new Error(
        `Unknown source adapter "${id}". Supported: ${Object.keys(SOURCE_ADAPTERS).join(", ")}`,
      );
    }
  }
  if (options.feedUrl) {
    validateOfficialFetchUrl(options.feedUrl);
  }
  return options;
}

export async function runImport(options, { curated = [], fetchImpl = globalThis.fetch, checkedOn } = {}) {
  const today = checkedOn || new Date().toISOString().slice(0, 10);
  const collected = [];
  const errors = [];

  for (const id of options.sources) {
    const adapter = SOURCE_ADAPTERS[id];
    try {
      const items = await adapter.fetch({
        feedUrl: options.feedUrl,
        fetchImpl,
        checkedOn: today,
        region: options.region,
        authority: options.authority,
        jurisdiction: options.jurisdiction,
        category: options.category,
      });
      collected.push(...items);
    } catch (error) {
      if (!options.continueOnError) throw error;
      errors.push({ source: id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const programs = mergeImportedPrograms(collected, curated, today);
  return { programs, errors };
}

export async function writeImportSnapshot(options, programs, catalogDir) {
  const snapshot = JSON.stringify(programs, null, 2) + "\n";
  if (options.outFile) {
    await writeFile(options.outFile, snapshot, "utf8");
    console.log(`Saved ${programs.length} official guides to ${options.outFile}.`);
  } else if (options.write) {
    const targetName = options.sources.length === 1 && options.sources[0] === "govuk"
      ? "programs.govuk.json"
      : "programs.imported.json";
    const staged = new URL(`${targetName}.${randomUUID()}.tmp`, catalogDir);
    try {
      await writeFile(staged, snapshot, "utf8");
      await rename(staged, new URL(targetName, catalogDir));
    } finally {
      await rm(staged, { force: true });
    }
    console.log(`Saved ${programs.length} official guides to ${targetName} (${options.sources.join(", ")}). Review the catalog diff before publishing.`);
  } else {
    process.stdout.write(snapshot);
  }
}

async function main(args) {
  const options = parseCliArgs(args);
  const catalogDir = new URL("../apps/web/src/lib/", import.meta.url);
  const { programs: curated } = JSON.parse(await readFile(new URL("programs.json", catalogDir), "utf8"));
  const { programs, errors } = await runImport(options, { curated });
  for (const failure of errors) {
    console.error(`[warn] adapter ${failure.source} failed: ${failure.error}`);
  }
  if (!programs.length) {
    throw new Error("No official programs matched the import");
  }
  await writeImportSnapshot(options, programs, catalogDir);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.cause?.message ?? error.message);
    process.exitCode = 1;
  });
}
