import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "./is-direct-run.mjs";

function stripFencedCode(markdown) {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  const out = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const open = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (open && (open[1][0] !== "`" || !open[2].includes("`"))) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        out.push("");
        continue;
      }
      out.push(line);
      continue;
    }

    const trimmed = line.replace(/^ {0,3}/, "").replace(/[ \t]+$/, "");
    if (
      trimmed.length >= fenceLen &&
      [...trimmed].every((ch) => ch === fenceChar)
    ) {
      fenceChar = "";
      fenceLen = 0;
    }
    out.push("");
  }

  return out.join("\n");
}

function stripInlineCode(markdown) {
  let out = "";
  let i = 0;
  while (i < markdown.length) {
    if (markdown[i] === "`") {
      let ticks = 0;
      while (i + ticks < markdown.length && markdown[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      let searchFrom = i + ticks;
      const paragraphBreak = /\r?\n[ \t]*\r?\n/.exec(markdown.slice(searchFrom));
      const searchLimit = paragraphBreak ? searchFrom + paragraphBreak.index : markdown.length;
      let close = -1;
      while (searchFrom < searchLimit) {
        const idx = markdown.indexOf(delim, searchFrom);
        if (idx === -1 || idx + ticks > searchLimit) break;
        const beforeOk = idx === 0 || markdown[idx - 1] !== "`";
        const afterOk = idx + ticks >= markdown.length || markdown[idx + ticks] !== "`";
        if (beforeOk && afterOk) {
          close = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
      out += delim;
      i += ticks;
      continue;
    }
    out += markdown[i];
    i += 1;
  }
  return out;
}

function stripHtmlTags(text) {
  let current = text;
  while (true) {
    let out = "";
    let i = 0;
    while (i < current.length) {
      if (
        current[i] === "<" &&
        (current[i + 1] === "/" || /[a-zA-Z!]/.test(current[i + 1] ?? ""))
      ) {
        const close = current.indexOf(">", i + 1);
        if (close !== -1) {
          i = close + 1;
          continue;
        }
      }
      out += current[i];
      i += 1;
    }
    if (out === current) return out;
    current = out;
  }
}

const NAMED_HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(text) {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, name) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? match;
  });
}

function stripHtmlComments(markdown) {
  let out = "";
  let i = 0;
  while (i < markdown.length) {
    const start = markdown.indexOf("<!--", i);
    if (start === -1) {
      out += markdown.slice(i);
      break;
    }
    out += markdown.slice(i, start);
    const end = markdown.indexOf("-->", start + 4);
    if (end === -1) {
      out += markdown.slice(start);
      break;
    }
    out += markdown.slice(start, end + 3).replace(/[^\n]/g, "");
    i = end + 3;
  }
  return out;
}

function stripMarkdownFormatting(text) {
  return decodeHtmlEntities(
    stripHtmlTags(
      text
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"),
    ),
  )
    .replace(/[*~]/g, "")
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, "");
}

function slugifyHeading(raw) {
  let combined = "";
  let i = 0;
  let plainStart = 0;

  while (i < raw.length) {
    if (raw[i] === "`") {
      let ticks = 0;
      while (i + ticks < raw.length && raw[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      let searchFrom = i + ticks;
      let close = -1;
      while (searchFrom < raw.length) {
        const idx = raw.indexOf(delim, searchFrom);
        if (idx === -1) break;
        const beforeOk = idx === 0 || raw[idx - 1] !== "`";
        const afterOk = idx + ticks >= raw.length || raw[idx + ticks] !== "`";
        if (beforeOk && afterOk) {
          close = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (close !== -1) {
        combined += stripMarkdownFormatting(raw.slice(plainStart, i));
        combined += raw.slice(i + ticks, close);
        i = close + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    i += 1;
  }

  combined += stripMarkdownFormatting(raw.slice(plainStart));
  return combined
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} \t_-]/gu, "")
    .replace(/[ \t]/g, "-");
}

function addHeadingAnchor(rawHeading, anchors, counts) {
  const base = slugifyHeading(rawHeading);
  if (!base) return;
  let suffix = counts.get(base) ?? 0;
  let candidate = suffix === 0 ? base : `${base}-${suffix}`;
  while (anchors.has(candidate)) {
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
  counts.set(base, suffix + 1);
  anchors.add(candidate);
}

export function extractAnchors(source) {
  const anchors = new Set();
  const counts = new Map();
  const markdown = stripHtmlComments(stripFencedCode(source));
  const lines = markdown.split("\n");

  let startLine = 0;
  if (lines[0]?.trim() === "---") {
    const endFrontmatter = lines.indexOf("---", 1);
    if (endFrontmatter !== -1) startLine = endFrontmatter + 1;
  }

  for (let i = startLine; i < lines.length; i += 1) {
    const line = lines[i];
    const atx = line.match(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/);
    if (atx) {
      addHeadingAnchor(atx[1], anchors, counts);
      continue;
    }

    const nextLine = lines[i + 1];
    if (
      nextLine !== undefined &&
      /^ {0,3}(?:=+|-+)[ \t]*$/.test(nextLine) &&
      line.trim() !== "" &&
      !/^ {0,3}(?:>|[-*+][ \t]|\d+[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:---+|===+)[ \t]*$)/.test(line)
    ) {
      addHeadingAnchor(line, anchors, counts);
      i += 1;
    }
  }

  for (const [, attrs] of stripInlineCode(markdown).matchAll(/<(?:a|h[1-6]|div|span|section)\b([^>]*)>/gi)) {
    for (const [, id] of attrs.matchAll(/\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
      anchors.add(id.trim().toLowerCase());
    }
  }

  return anchors;
}

export function extractLocalLinks(source) {
  const markdown = stripInlineCode(stripFencedCode(source));
  const targets = [
    ...markdown.matchAll(/\]\((<[^>]+>|[^\s)]+)(?:\s+"[^"]*")?\)/g),
    ...markdown.matchAll(/^\[[^\]]+\]:\s+(<[^>]+>|[^\s]+)/gm),
  ];
  const links = [];
  for (const [, target] of targets) {
    const url = target.replace(/^<|>$/g, "");
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(url)) continue;
    links.push(url);
  }
  return links;
}

function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = execFileSync("git", ["ls-files", "-z", "-c", "-o", "--exclude-standard", "--", "*.md"], {
    cwd: root,
    encoding: "utf8",
  }).split("\0").filter(Boolean);
  const anchorCache = new Map();

  function getAnchors(filePath) {
    if (!anchorCache.has(filePath)) {
      anchorCache.set(filePath, extractAnchors(readFileSync(filePath, "utf8")));
    }
    return anchorCache.get(filePath);
  }

  let errors = 0;
  for (const file of new Set(files)) {
    const absolute = resolve(root, file);
    if (!existsSync(absolute)) continue; // A tracked file may be deleted in the working tree.
    for (const url of extractLocalLinks(readFileSync(absolute, "utf8"))) {
      const hashIndex = url.indexOf("#");
      const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? "" : url.slice(hashIndex + 1);
      const rawPath = beforeHash.split("?")[0];

      const targetFile = rawPath ? resolve(dirname(absolute), decodeURIComponent(rawPath)) : absolute;
      if (!existsSync(targetFile)) {
        console.error(`${file}: missing linked path ${url}`);
        errors += 1;
        continue;
      }

      if (rawFragment && statSync(targetFile).isFile() && /\.(?:md|mdx)$/i.test(extname(targetFile))) {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment).trim().toLowerCase();
        } catch {
          fragment = rawFragment.trim().toLowerCase();
        }
        if (fragment && !getAnchors(targetFile).has(fragment)) {
          console.error(`${file}: missing heading anchor #${rawFragment} in ${url}`);
          errors += 1;
        }
      }
    }
  }
  if (errors) process.exitCode = 1;
  else console.log(`Relative Markdown paths and anchors checked across ${new Set(files).size} files`);
}

if (isDirectRun(import.meta.url)) {
  main();
}
