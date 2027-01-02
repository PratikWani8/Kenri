import test from "node:test";
import assert from "node:assert/strict";
import { extractAnchors, extractLocalLinks } from "./check-doc-links.mjs";

test("local links include references and fragments but skip external URLs and code", () => {
  const markdown = [
    '[Guide](<my guide.md> "Title") and [here](#usage)',
    "[Web](https://example.com) [CDN](//example.com) [email](mailto:a@example.com)",
    "``[example](ignored.md) with `ticks` inside``",
    "~~~md",
    "[example](also-ignored.md)",
    "~~~",
    "[details]: ../details.md#section",
  ].join("\n");

  assert.deepEqual(extractLocalLinks(markdown), ["my guide.md", "#usage", "../details.md#section"]);
});

test("heading anchors disambiguate repeated slugs and explicit numeric suffixes", () => {
  const markdown = "# Intro\n# Intro-1\n## Intro\nIntro\n===";
  assert.deepEqual([...extractAnchors(markdown)], ["intro", "intro-1", "intro-2", "intro-3"]);
});

test("anchors handle Markdown formatting, HTML, and Unicode", () => {
  const markdown = [
    "# **Café** [guide](guide.md) `foo_bar`",
    "Cr&#232;me",
    "---",
    '<a name="Legacy"></a> <span id="Custom">text</span>',
    '`<a id="example">`',
  ].join("\n");

  assert.deepEqual([...extractAnchors(markdown)], ["café-guide-foo_bar", "crème", "legacy", "custom"]);
});

test("front matter, comments and shorter fences cannot introduce headings", () => {
  const markdown = [
    "\uFEFF---", "# Metadata", "---",
    "<!--", "# Hidden", "-->",
    "````js", "# Example", "```", "# Still fenced", "````",
    "# Visible",
  ].join("\r\n");

  assert.deepEqual([...extractAnchors(markdown)], ["visible"]);
});
