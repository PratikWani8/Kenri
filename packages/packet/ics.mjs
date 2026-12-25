// RFC 5545 client-side .ics calendar event generator for scheme deadlines.
import { safeHttpUrl } from './pdf_export.mjs';

function escapeICS(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

// RFC 5545 3.1: a content line is at most 75 octets, a folded line continues
// after CRLF and one space, and a UTF-8 character is never split in half.
const encoder = new TextEncoder();

function foldLine(line) {
  const parts = [];
  let current = '';
  let octets = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    // Continuation lines carry the leading space, so they hold one octet less.
    const limit = parts.length === 0 ? 75 : 74;
    if (octets + size > limit) {
      parts.push(current);
      current = char;
      octets = size;
    } else {
      current += char;
      octets += size;
    }
  }
  parts.push(current);
  return parts.join('\r\n ');
}

// Parse YYYY-MM-DD (or compact YYYYMMDD) and reject dates that do not exist
// on the Gregorian calendar, e.g. 2026-02-31 or 2026-13-45. Date.UTC silently
// rolls overflow days into the next month, so round-trip the components.
function parseCalendarDate(dateISO) {
  const text = String(dateISO);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text) || /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (!match) {
    throw new Error(`Invalid ISO date: ${dateISO}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // Date.UTC maps years 0-99 to 1900-1999, so set the year explicitly.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid ISO date: ${dateISO}`);
  }
  return date;
}

function formatDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${String(date.getUTCFullYear()).padStart(4, '0')}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
}

// DTSTAMP records when the event was created, as a UTC date-time.
function formatStamp(dtStamp) {
  const date = new Date(dtStamp);
  const iso = Number.isNaN(date.getTime()) ? '' : date.toISOString();
  // Years outside 0000-9999 use an expanded, signed form RFC 5545 cannot hold.
  if (!/^\d{4}-/.test(iso)) {
    throw new Error(`Invalid dtStamp: ${dtStamp}`);
  }
  return `${iso.slice(0, 19).replace(/[-:]/g, '')}Z`;
}

/**
 * Build an all-day calendar event.
 *
 * @param {object} event
 * @param {string} event.uid Stable identifier; reuse it to update an event.
 * @param {string} event.summary
 * @param {string} event.description
 * @param {string} event.dateISO YYYY-MM-DD or YYYYMMDD.
 * @param {number|number[]} [event.reminderDaysBefore] One or more VALARMs.
 * @param {Date|string|number} [event.dtStamp] Creation time, now by default.
 * @param {string|null} [event.url] Omitted unless it is an http(s) URL.
 */
export function buildDeadlineICS({
  uid,
  summary,
  description,
  dateISO,
  reminderDaysBefore,
  dtStamp = new Date(),
  url,
}) {
  const start = parseCalendarDate(dateISO);
  const dt = formatDate(start);
  // RFC 5545 all-day events end at the start of the following day.
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  if (end.getUTCFullYear() > 9999) {
    throw new Error(`Invalid ISO date: ${dateISO} (next day is not a four-digit year)`);
  }
  const reminders = reminderDaysBefore === undefined ? [] : [reminderDaysBefore].flat();
  for (const days of reminders) {
    if (!Number.isSafeInteger(days) || days < 0) {
      throw new Error(`Invalid reminderDaysBefore: ${days}`);
    }
  }
  const link = safeHttpUrl(url);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kenri//Application Packet//EN',
    'BEGIN:VEVENT',
    `UID:${escapeICS(uid)}`,
    `DTSTAMP:${formatStamp(dtStamp)}`,
    `DTSTART;VALUE=DATE:${dt}`,
    `DTEND;VALUE=DATE:${formatDate(end)}`,
    `SUMMARY:${escapeICS(summary)}`,
    `DESCRIPTION:${escapeICS(description)}`,
  ];
  if (link) lines.push(`URL:${link}`);
  for (const days of new Set(reminders)) {
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `TRIGGER:-P${days}D`,
      `DESCRIPTION:${escapeICS(summary)}`,
      'END:VALARM',
    );
  }
  lines.push('END:VEVENT', 'END:VCALENDAR', '');
  return lines.map(foldLine).join('\r\n');
}
