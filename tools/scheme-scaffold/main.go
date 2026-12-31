package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const usage = "usage: scheme-scaffold [flags] <jurisdiction> <slug>"

// slugPattern is the only shape allowed for a jurisdiction or scheme slug:
// lowercase letters, digits and hyphens. Anything else (path separators,
// "..", dots, underscores, uppercase, spaces) is rejected before it can
// reach a filesystem path.
var slugPattern = regexp.MustCompile(`^[a-z0-9-]+$`)

func validateSlug(name, value string) error {
	if !slugPattern.MatchString(value) {
		return fmt.Errorf("%s %q is not a valid slug: use lowercase letters, digits and hyphens only", name, value)
	}
	if value[0] == '-' || value[len(value)-1] == '-' {
		return fmt.Errorf("%s %q is not a valid slug: it must not start or end with a hyphen", name, value)
	}
	return nil
}

// ownerPattern matches a CODEOWNERS-style GitHub handle: @user or @org/team.
var ownerPattern = regexp.MustCompile(`^@[A-Za-z0-9-]+(/[A-Za-z0-9_.-]+)?$`)

// languagePattern matches BCP 47 style tags such as en, hi or pt-BR.
var languagePattern = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)

// metadata holds the optional catalog details written into the scaffold.
type metadata struct {
	Authority   string
	OfficialURL string
	Category    string
	Language    string
	Owner       string
}

func defaultMetadata() metadata {
	return metadata{
		Authority:   "TODO",
		OfficialURL: "https://example.org",
		Category:    "general",
		Language:    "en",
		Owner:       "@SynthReaper",
	}
}

func (m metadata) validate() error {
	if strings.TrimSpace(m.Authority) == "" {
		return errors.New("authority must not be empty")
	}
	if err := validateScalar("authority", m.Authority); err != nil {
		return err
	}
	if err := validateScalar("official-url", m.OfficialURL); err != nil {
		return err
	}
	u, err := url.Parse(m.OfficialURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return fmt.Errorf("official-url %q must be an absolute http(s) URL", m.OfficialURL)
	}
	if err := validateSlug("category", m.Category); err != nil {
		return err
	}
	if !languagePattern.MatchString(m.Language) {
		return fmt.Errorf("language %q is not a valid language tag, for example en or pt-BR", m.Language)
	}
	if !ownerPattern.MatchString(m.Owner) {
		return fmt.Errorf("owner %q must be a GitHub handle such as @user or @org/team", m.Owner)
	}
	return nil
}

// validateScalar rejects text that yamlQuote cannot represent. The rulepack
// loader does not process escape sequences, so a value containing both quote
// styles has no form that the loader and a full YAML parser read the same way.
func validateScalar(name, value string) error {
	if !utf8.ValidString(value) {
		return fmt.Errorf("%s must be valid UTF-8", name)
	}
	if strings.IndexFunc(value, disallowedInYAML) >= 0 {
		return fmt.Errorf("%s must be a single line without control characters or noncharacters", name)
	}
	if strings.ContainsAny(value, `"\`) && strings.Contains(value, "'") {
		return fmt.Errorf("%s must not combine a single quote with a double quote or backslash", name)
	}
	return nil
}

// disallowedInYAML reports runes that YAML forbids in a stream (controls,
// U+FFFE, U+FFFF) or that some parsers treat as line breaks (U+2028, U+2029).
func disallowedInYAML(r rune) bool {
	return unicode.IsControl(r) || r == 0xFFFE || r == 0xFFFF || r == 0x2028 || r == 0x2029
}

// yamlQuote quotes a value accepted by validateScalar so that YAML syntax
// (": ", " #") and implicit types (the language tag "no") stay plain text.
func yamlQuote(value string) string {
	if strings.ContainsAny(value, `"\`) {
		return "'" + value + "'"
	}
	return `"` + value + `"`
}

// scaffold creates rulepacks/<jur>/draft/<slug> under root with OWNERS,
// scheme.yaml and a starter 0.1.0.yaml rulepack that rulepack-lint and
// rulepack-test can validate straight away. It refuses to overwrite any
// file that already exists. Generated dates are relative to now in UTC.
func scaffold(root, jur, slug string, meta metadata, now time.Time) (string, error) {
	return scaffoldWithWriter(root, jur, slug, meta, now, writeNewFile)
}

func scaffoldWithWriter(root, jur, slug string, meta metadata, now time.Time, write func(string, string) error) (string, error) {
	if err := validateSlug("jurisdiction", jur); err != nil {
		return "", err
	}
	if err := validateSlug("slug", slug); err != nil {
		return "", err
	}
	if err := meta.validate(); err != nil {
		return "", err
	}
	dir := filepath.Join(root, "rulepacks", jur, "draft", slug)
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return "", fmt.Errorf("mkdir: %w", err)
	}
	files := []struct {
		name    string
		content string
	}{
		{"OWNERS", "# Named jurisdiction reviewers\n" + meta.Owner + "\n"},
		{"scheme.yaml", schemeYAML(jur, slug, meta)},
		{"0.1.0.yaml", starterRulepackYAML(jur, slug, meta, now)},
	}
	mkdirErr := os.Mkdir(dir, 0755)
	if mkdirErr != nil && !os.IsExist(mkdirErr) {
		return "", mkdirErr
	}
	var created []string
	complete := false
	defer func() {
		if !complete {
			for _, path := range created {
				_ = os.Remove(path)
			}
			if mkdirErr == nil {
				_ = os.Remove(dir)
			}
		}
	}()
	for _, f := range files {
		if _, err := os.Lstat(filepath.Join(dir, f.name)); err == nil {
			return "", fmt.Errorf("write %s: %w", f.name, os.ErrExist)
		} else if !os.IsNotExist(err) {
			return "", err
		}
	}
	for _, f := range files {
		path := filepath.Join(dir, f.name)
		if err := write(path, f.content); err != nil {
			return "", err
		}
		created = append(created, path)
	}
	complete = true
	return dir, nil
}

// writeNewFile writes content only if path does not exist yet, so
// re-running the scaffold never clobbers work already in the directory.
func writeNewFile(path, content string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	if _, err := f.WriteString(content); err != nil {
		f.Close()
		_ = os.Remove(path)
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	return nil
}

func schemeYAML(jur, slug string, meta metadata) string {
	return fmt.Sprintf("id: %s.draft.%s\njurisdiction: %s\nauthority: %s\nnames:\n  en: %s\ncategories:\n  - %s\nofficial_url: %s\nlanguages:\n  - %s\n",
		jur, slug, jur, yamlQuote(meta.Authority), slug, yamlQuote(meta.Category), yamlQuote(meta.OfficialURL), yamlQuote(meta.Language))
}

// starterRulepackYAML is a minimal draft rulepack with starter inputs, a
// parameter, criteria and boundary tests. The age/enrolled rules are
// placeholders: replace them, the authority and the source with the real
// scheme before publishing. It passes rulepack-lint and rulepack-test
// (including --mutate) as scaffolded. The test cases sit on
// the effective date and the day before it, pinning the generated boundary.
func starterRulepackYAML(jur, slug string, meta metadata, now time.Time) string {
	now = now.UTC()
	today := now.Format(time.DateOnly)
	dayBefore := now.AddDate(0, 0, -1).Format(time.DateOnly)
	reviewDue := now.AddDate(1, 0, 0).Format(time.DateOnly)
	return fmt.Sprintf(`schema_version: 1
id: %[1]s.draft.%[2]s
version: 0.1.0
status: draft
jurisdiction: %[1]s
authority: %[3]s
effective:
  from: %[5]s
  to: null
review_due: %[6]s
sources:
  - id: todo
    title: "TODO: official guidelines"
    url: %[4]s
    retrieved: %[5]s
inputs:
  - id: age
    type: int
    mutable: true
    ask: q.age
  - id: enrolled
    type: bool
    mutable: true
    ask: q.enrolled
parameters:
  - id: minimum_age
    type: int
    values:
      - from: %[5]s
        value: 18
    source: todo
    clause: "TODO"
criteria:
  - id: minimum-age
    kind: require
    when: "age >= minimum_age"
    source: todo
    clause: "TODO"
    reason_key: r.below_minimum_age
  - id: enrolled
    kind: require
    when: "enrolled"
    source: todo
    clause: "TODO"
    reason_key: r.not_enrolled
tests:
  - name: meets the minimum age and is enrolled
    as_of: %[5]s
    given:
      age: 18
      enrolled: true
    expect: eligible
  - name: one year below the minimum age
    as_of: %[5]s
    given:
      age: 17
      enrolled: true
    expect: ineligible
  - name: not enrolled
    as_of: %[5]s
    given:
      age: 18
      enrolled: false
    expect: ineligible
  - name: day before the rules take effect
    as_of: %[7]s
    given:
      age: 18
      enrolled: true
    expect: not_in_force
`, jur, slug, yamlQuote(meta.Authority), yamlQuote(meta.OfficialURL), today, reviewDue, dayBefore)
}

// parseArgs reads the two positional arguments and the optional metadata
// flags, which may appear before, between or after the positionals.
func parseArgs(args []string, output io.Writer) (jur, slug string, meta metadata, err error) {
	meta = defaultMetadata()
	fs := flag.NewFlagSet("scheme-scaffold", flag.ContinueOnError)
	fs.SetOutput(output)
	fs.Usage = func() {
		fmt.Fprintln(output, usage)
		fs.PrintDefaults()
	}
	fs.StringVar(&meta.Authority, "authority", meta.Authority, "issuing authority")
	fs.StringVar(&meta.OfficialURL, "official-url", meta.OfficialURL, "official scheme page, also used as the starter source `URL`")
	fs.StringVar(&meta.Category, "category", meta.Category, "catalog category slug")
	fs.StringVar(&meta.Language, "language", meta.Language, "language tag of the scheme")
	fs.StringVar(&meta.Owner, "owner", meta.Owner, "reviewer GitHub `handle` written to OWNERS")

	// The flag package stops at the first positional, so resume after each.
	var positional []string
	for {
		if err := fs.Parse(args); err != nil {
			return "", "", metadata{}, err
		}
		if fs.NArg() == 0 {
			break
		}
		positional = append(positional, fs.Arg(0))
		args = fs.Args()[1:]
	}
	if len(positional) != 2 {
		fs.Usage()
		return "", "", metadata{}, fmt.Errorf("expected 2 positional arguments, got %d", len(positional))
	}
	return positional[0], positional[1], meta, nil
}

func main() {
	jur, slug, meta, err := parseArgs(os.Args[1:], os.Stderr)
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		os.Exit(2)
	}
	dir, err := scaffold(".", jur, slug, meta, time.Now())
	if err != nil {
		fmt.Fprintf(os.Stderr, "scheme-scaffold: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("Scaffolded %s\n", dir)
}
