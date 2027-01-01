package rpfile

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/SynthReaper/Kenri/packages/engine"
)

// TestCase mirrors a rulepack tests[] entry. ExpectMissing and
// ExpectCriteria are optional: nil means "not specified", so older
// rulepacks keep checking only the outcome. When present they are
// verified exactly (missing-input set, per-criterion true/false/unknown).
type TestCase struct {
	Name           string
	AsOf           string
	Given          engine.Inputs
	Expect         string
	ExpectMissing  []string
	ExpectCriteria map[string]string
}

// SourceMetadata holds the provenance of an upstream source.
type SourceMetadata struct {
	ID             string
	Title          string
	URL            string
	SnapshotSHA256 string
	Retrieved      string
}

// Document holds a parsed rulepack and its embedded tests.
type Document struct {
	Path      string
	Rulepack  engine.Rulepack
	ReviewDue string
	ReviewBy  string
	Sources   []SourceMetadata
	Tests     []TestCase
}

// ReviewDeadline returns the review date from the rulepack metadata.
func (d *Document) ReviewDeadline() string {
	if d.ReviewBy != "" {
		return d.ReviewBy
	}

	return d.ReviewDue
}

// FindRulepacks walks root for versioned rulepack YAML files (excluding scheme.yaml).
func FindRulepacks(root string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		name := d.Name()
		if (strings.HasSuffix(name, ".yaml") || strings.HasSuffix(name, ".yml")) && name != "scheme.yaml" {
			files = append(files, p)
		}
		return nil
	})
	return files, err
}

// Load parses a Kenri rulepack YAML file using a zero-dependency line/indent parser.
func Load(path string) (*Document, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	doc := &Document{Path: path}
	lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
	section := ""
	testSub := "" // given | expect_criteria, within a tests[] entry

	for idx := 0; idx < len(lines); idx++ {
		line := stripComment(lines[idx])
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		indent := countIndent(line)

		if indent == 0 {
			k, v := splitKV(trimmed)
			switch k {
			case "schema_version":
				doc.Rulepack.SchemaVersion, _ = strconv.Atoi(v)
			case "id":
				doc.Rulepack.ID = unquote(v)
			case "version":
				doc.Rulepack.Version = unquote(v)
			case "status":
				doc.Rulepack.Status = unquote(v)
			case "jurisdiction":
				doc.Rulepack.Jurisdiction = unquote(v)
			case "authority":
				doc.Rulepack.Authority = unquote(v)
			case "review_due":
				doc.ReviewDue = unquote(v)

			case "review_by":
				doc.ReviewBy = unquote(v)
			case "interactions":
				if v != "" && v != "[]" {
					return nil, fmt.Errorf("%s:%d: interactions must be a block list or []", path, idx+1)
				}
				if v == "" {
					next, err := loadInteractions(doc, lines, idx+1)
					if err != nil {
						return nil, err
					}
					idx = next - 1
				}
				section = ""
			case "effective", "sources", "provenance", "inputs", "parameters", "derived", "criteria", "tests":
				section = k
			default:
				section = ""
			}
			continue
		}

		switch section {
		case "provenance":
			k, v := splitKV(trimmed)

			if indent == 2 && k == "review_by" {
				doc.ReviewBy = unquote(v)
			}
		case "effective":
			k, v := splitKV(trimmed)
			if k == "from" {
				doc.Rulepack.Effective.From = unquote(v)
			} else if k == "to" && v != "null" && v != "" {
				s := unquote(v)
				doc.Rulepack.Effective.To = &s
			}
		case "sources":
			if indent == 2 && strings.HasPrefix(trimmed, "- ") {
				doc.Sources = append(
					doc.Sources,
					SourceMetadata{},
				)
			}

			if len(doc.Sources) > 0 {
				cur := &doc.Sources[len(doc.Sources)-1]

				k, v := splitKV(
					strings.TrimPrefix(trimmed, "- "),
				)

				switch k {
				case "id":
					cur.ID = unquote(v)

				case "title":
					cur.Title = unquote(v)

				case "url":
					cur.URL = unquote(v)

				case "snapshot_sha256":
					cur.SnapshotSHA256 = unquote(v)

				case "retrieved":
					cur.Retrieved = unquote(v)
				}
			}
		case "inputs":
			if strings.HasPrefix(trimmed, "- ") {
				doc.Rulepack.Inputs = append(doc.Rulepack.Inputs, engine.InputSpec{})
			}
			if len(doc.Rulepack.Inputs) > 0 {
				cur := &doc.Rulepack.Inputs[len(doc.Rulepack.Inputs)-1]
				k, v := splitKV(strings.TrimPrefix(trimmed, "- "))
				switch k {
				case "id":
					cur.ID = unquote(v)
				case "type":
					cur.Type = unquote(v)
				case "currency":
					cur.Currency = unquote(v)
				case "pii":
					cur.PII = unquote(v)
				case "mutable":
					cur.Mutable = v == "true"
				case "ask":
					cur.Ask = unquote(v)
				case "values":
					cur.Values = parseInlineList(v)
				}
			}
		case "parameters":
			if indent == 2 && strings.HasPrefix(trimmed, "- ") {
				doc.Rulepack.Parameters = append(doc.Rulepack.Parameters, engine.ParameterSpec{})
			}
			if len(doc.Rulepack.Parameters) > 0 {
				cur := &doc.Rulepack.Parameters[len(doc.Rulepack.Parameters)-1]
				if indent >= 6 && strings.HasPrefix(trimmed, "- ") {
					cur.Values = append(cur.Values, engine.ParameterValue{})
				}
				k, v := splitKV(strings.TrimPrefix(trimmed, "- "))
				if indent >= 6 && len(cur.Values) > 0 {
					pv := &cur.Values[len(cur.Values)-1]
					if k == "from" {
						pv.From = unquote(v)
					} else if k == "to" && v != "null" && v != "" {
						pv.To = unquote(v)
					} else if k == "value" {
						pv.Value = parseScalar(v)
					}
				} else {
					switch k {
					case "id":
						cur.ID = unquote(v)
					case "type":
						cur.Type = unquote(v)
					case "currency":
						cur.Currency = unquote(v)
					case "source":
						cur.Source = unquote(v)
					case "clause":
						cur.Clause = unquote(v)
					}
				}
			}
		case "derived":
			if strings.HasPrefix(trimmed, "- ") {
				doc.Rulepack.Derived = append(doc.Rulepack.Derived, engine.DerivedSpec{})
			}
			if len(doc.Rulepack.Derived) > 0 {
				cur := &doc.Rulepack.Derived[len(doc.Rulepack.Derived)-1]
				k, v := splitKV(strings.TrimPrefix(trimmed, "- "))
				if k == "id" {
					cur.ID = unquote(v)
				} else if k == "expr" {
					cur.Expr = unquote(v)
				}
			}
		case "criteria":
			if strings.HasPrefix(trimmed, "- ") {
				doc.Rulepack.Criteria = append(doc.Rulepack.Criteria, engine.Criterion{})
			}
			if len(doc.Rulepack.Criteria) > 0 {
				cur := &doc.Rulepack.Criteria[len(doc.Rulepack.Criteria)-1]
				k, v := splitKV(strings.TrimPrefix(trimmed, "- "))
				switch k {
				case "id":
					cur.ID = unquote(v)
				case "kind":
					cur.Kind = unquote(v)
				case "when":
					cur.When = unquote(v)
				case "source":
					cur.Source = unquote(v)
				case "clause":
					cur.Clause = unquote(v)
				case "description":
					if strings.HasPrefix(v, "|") || strings.HasPrefix(v, ">") {
						keyIndent := indent
						if strings.HasPrefix(trimmed, "- ") {
							keyIndent += 2
						}
						value, last, err := descriptionBlock(lines, idx, keyIndent, v)
						if err != nil {
							return nil, fmt.Errorf("%s:%d: description: %w", path, idx+1, err)
						}
						cur.Description, idx = value, last
					} else {
						cur.Description = unquote(v)
					}
				case "reason_key":
					cur.ReasonKey = unquote(v)
				case "text_key":
					cur.TextKey = unquote(v)
				}
			}
		case "tests":
			if indent == 2 && strings.HasPrefix(trimmed, "- ") {
				doc.Tests = append(doc.Tests, TestCase{Given: engine.Inputs{}})
				testSub = ""
			}
			if len(doc.Tests) > 0 {
				cur := &doc.Tests[len(doc.Tests)-1]
				k, v := splitKV(strings.TrimPrefix(trimmed, "- "))
				if indent >= 6 {
					if testSub == "expect_criteria" {
						if cur.ExpectCriteria == nil {
							cur.ExpectCriteria = map[string]string{}
						}
						cur.ExpectCriteria[k] = unquote(v)
					} else {
						if v == "" {
							val, nextIdx := parseYAMLValue(lines, idx+1, indent)
							cur.Given[k] = val
							idx = nextIdx
						} else {
							cur.Given[k] = parseScalar(v)
						}
					}
				} else {
					testSub = k
					switch k {
					case "name":
						cur.Name = unquote(v)
					case "as_of":
						cur.AsOf = unquote(v)
					case "expect":
						cur.Expect = unquote(v)
					case "expect_missing":
						cur.ExpectMissing = parseInlineList(v)
						if cur.ExpectMissing == nil {
							cur.ExpectMissing = []string{}
						}
					}
				}
			}
		}
	}

	if doc.Rulepack.ID == "" {
		return nil, fmt.Errorf("%s: missing rulepack id", path)
	}
	return doc, nil
}

// Lint validates structural, citation, and duplicate-ID invariants. It also
// runs engine.Compile so expression syntax errors, duplicate derived ids,
// derived cycles, and require/exclude criteria without a when clause are
// reported, validates ISO calendar dates, detects overlapping
// parameter.values intervals, and checks that non-draft source references
// resolve to doc.Sources.
func Lint(doc *Document) []string {
	var errs []string
	rp := doc.Rulepack
	if rp.SchemaVersion != 1 {
		errs = append(errs, "schema_version must be 1")
	}
	if rp.Effective.From == "" {
		errs = append(errs, "effective.from is required")
	} else if !isISODate(rp.Effective.From) {
		errs = append(errs, fmt.Sprintf("effective.from %q is not a valid ISO calendar date", rp.Effective.From))
	}
	if rp.Effective.To != nil {
		to := *rp.Effective.To
		switch {
		case !isISODate(to):
			errs = append(errs, fmt.Sprintf("effective.to %q is not a valid ISO calendar date", to))
		case rp.Effective.From != "" && isISODate(rp.Effective.From) && to < rp.Effective.From:
			errs = append(errs, "effective.to precedes effective.from")
		}
	}
	for _, f := range []struct{ name, value string }{
		{"review_due", doc.ReviewDue},
		{"review_by", doc.ReviewBy},
	} {
		if f.value != "" && !isISODate(f.value) {
			errs = append(errs, fmt.Sprintf("%s %q is not a valid ISO calendar date", f.name, f.value))
		}
	}
	for i, s := range doc.Sources {
		if s.Retrieved != "" && !isISODate(s.Retrieved) {
			errs = append(errs, fmt.Sprintf("source %q retrieved %q is not a valid ISO calendar date", sourceLabel(s, i), s.Retrieved))
		}
	}
	seenIDs := map[string]map[string]bool{
		"as_of": {"reserved": true},
	}
	reportedIDCollisions := map[string]bool{}
	registerID := func(id, namespace string) {
		namespaces := seenIDs[id]
		if namespaces == nil {
			namespaces = map[string]bool{}
			seenIDs[id] = namespaces
		}
		for existing := range namespaces {
			if existing == namespace {
				continue
			}
			first, second := existing, namespace
			if first > second {
				first, second = second, first
			}
			collision := id + "\x00" + first + "\x00" + second
			if !reportedIDCollisions[collision] {
				errs = append(errs, fmt.Sprintf("id %q collides across %s and %s namespaces", id, first, second))
				reportedIDCollisions[collision] = true
			}
		}
		namespaces[namespace] = true
	}
	seenInputs := map[string]bool{}
	for _, in := range rp.Inputs {
		if seenInputs[in.ID] {
			errs = append(errs, fmt.Sprintf("duplicate input id %q", in.ID))
		}
		seenInputs[in.ID] = true
		registerID(in.ID, "input")
		if !isSupportedType(in.Type) {
			errs = append(errs, fmt.Sprintf("input %q has invalid type %q", in.ID, in.Type))
		}
	}
	declared := map[string]bool{"as_of": true, "true": true, "false": true, "and": true, "or": true, "not": true, "in": true,
		"years_between": true, "months_between": true, "between": true, "min": true, "max": true, "is_set": true,
		"any": true, "all": true, "count": true, "sum": true}
	for _, in := range rp.Inputs {
		declared[in.ID] = true
	}
	sources := map[string]bool{}
	for _, s := range doc.Sources {
		if s.ID != "" {
			sources[s.ID] = true
		}
	}
	nonDraft := rp.Status != "draft"
	seenParams := map[string]bool{}
	for _, p := range rp.Parameters {
		if seenParams[p.ID] {
			errs = append(errs, fmt.Sprintf("duplicate parameter id %q", p.ID))
		}
		seenParams[p.ID] = true
		registerID(p.ID, "parameter")
		if p.Type != "" && !isSupportedType(p.Type) {
			errs = append(errs, fmt.Sprintf("parameter %q has invalid type %q", p.ID, p.Type))
		}
		declared[p.ID] = true
		for i, pv := range p.Values {
			fromOK := pv.From == "" || isISODate(pv.From)
			toOK := pv.To == "" || isISODate(pv.To)
			if !fromOK {
				errs = append(errs, fmt.Sprintf("parameter %q value %d from %q is not a valid ISO calendar date", p.ID, i+1, pv.From))
			}
			if !toOK {
				errs = append(errs, fmt.Sprintf("parameter %q value %d to %q is not a valid ISO calendar date", p.ID, i+1, pv.To))
			}
			if pv.To != "" && pv.From != "" && fromOK && toOK && pv.To < pv.From {
				errs = append(errs, fmt.Sprintf("parameter %q value to %s precedes from %s", p.ID, pv.To, pv.From))
			}
		}
		errs = append(errs, overlappingParameterValues(p)...)
		if nonDraft && (p.Source == "" || p.Clause == "") {
			errs = append(errs, fmt.Sprintf("non-draft parameter %q missing source/clause", p.ID))
		}
		if nonDraft && p.Source != "" && !sources[p.Source] {
			errs = append(errs, fmt.Sprintf("non-draft parameter %q references unknown source %q", p.ID, p.Source))
		}
	}
	// Pre-populate all derived IDs so forward references between derived
	// expressions are allowed during lint.
	for _, d := range rp.Derived {
		registerID(d.ID, "derived")
		declared[d.ID] = true
	}
	for _, d := range rp.Derived {
		for _, id := range extractVarIdentifiers(d.Expr) {
			if id == d.ID || !declared[id] {
				errs = append(errs, fmt.Sprintf("derived %q references unknown identifier %q", d.ID, id))
			}
		}
	}
	seenCrit := map[string]bool{}
	for _, c := range rp.Criteria {
		if seenCrit[c.ID] {
			errs = append(errs, fmt.Sprintf("duplicate criterion id %q", c.ID))
		}
		seenCrit[c.ID] = true
		switch c.Kind {
		case "require", "exclude", "verify":
		default:
			errs = append(errs, fmt.Sprintf("criterion %q has invalid kind %q (must be require, exclude, or verify)", c.ID, c.Kind))
		}
		if nonDraft && (c.Source == "" || c.Clause == "") {
			errs = append(errs, fmt.Sprintf("non-draft criterion %q missing source/clause", c.ID))
		}
		if nonDraft && c.Source != "" && !sources[c.Source] {
			errs = append(errs, fmt.Sprintf("non-draft criterion %q references unknown source %q", c.ID, c.Source))
		}
		for _, id := range extractIdentifiers(c.When) {
			if !declared[id] {
				errs = append(errs, fmt.Sprintf("criterion %q references unknown identifier %q", c.ID, id))
			}
		}
	}
	for i, tc := range doc.Tests {
		if tc.AsOf != "" && !isISODate(tc.AsOf) {
			errs = append(errs, fmt.Sprintf("test %q as_of %q is not a valid ISO calendar date", testLabel(tc, i), tc.AsOf))
		}
	}
	if len(doc.Tests) == 0 {
		errs = append(errs, "at least one test case is required")
	}
	if _, err := engine.Compile(&doc.Rulepack); err != nil {
		errs = append(errs, fmt.Sprintf("compile: %v", err))
	}
	if err := engine.ValidateInteractions(&doc.Rulepack); err != nil {
		errs = append(errs, err.Error())
	}
	return errs
}

func isSupportedType(t string) bool {
	switch t {
	case "bool", "int", "decimal", "money", "date", "enum", "string":
		return true
	}
	return strings.HasPrefix(t, "list<") && strings.HasSuffix(t, ">")
}

func sourceLabel(s SourceMetadata, i int) string {
	if s.ID != "" {
		return s.ID
	}
	return "#" + strconv.Itoa(i+1)
}

func testLabel(tc TestCase, i int) string {
	if tc.Name != "" {
		return tc.Name
	}
	return "#" + strconv.Itoa(i+1)
}

// overlappingParameterValues reports pairs of a parameter's values whose
// inclusive [from, to] intervals share at least one day. An empty to is
// open-ended; intervals with a missing from or a malformed/inverted bound are
// skipped so the
// dedicated date checks own those errors.
func overlappingParameterValues(p engine.ParameterSpec) []string {
	type span struct {
		from, to string
		idx      int
	}
	var spans []span
	for i, pv := range p.Values {
		if pv.From == "" || !isISODate(pv.From) {
			continue
		}
		if pv.To != "" && (!isISODate(pv.To) || pv.To < pv.From) {
			continue
		}
		spans = append(spans, span{from: pv.From, to: pv.To, idx: i + 1})
	}
	var errs []string
	for i := 0; i < len(spans); i++ {
		for j := i + 1; j < len(spans); j++ {
			a, b := spans[i], spans[j]
			if a.from > b.from {
				a, b = b, a
			}
			if a.to == "" || b.from <= a.to {
				errs = append(errs, fmt.Sprintf("parameter %q values %d and %d have overlapping intervals (%s..%s and %s..%s)",
					p.ID, a.idx, b.idx, a.from, openEnd(a.to), b.from, openEnd(b.to)))
			}
		}
	}
	return errs
}

func openEnd(to string) string {
	if to == "" {
		return "open"
	}
	return to
}

// isISODate reports whether s is a calendar date in strict YYYY-MM-DD form,
// including Gregorian leap-day rules. Unlike time parsing it rejects
// unpadded months/days and trailing time components.
func isISODate(s string) bool {
	if len(s) != 10 || s[4] != '-' || s[7] != '-' {
		return false
	}
	for i := 0; i < len(s); i++ {
		if i == 4 || i == 7 {
			continue
		}
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	y, _ := strconv.Atoi(s[0:4])
	m, _ := strconv.Atoi(s[5:7])
	d, _ := strconv.Atoi(s[8:10])
	if y == 0 || m < 1 || m > 12 || d < 1 {
		return false
	}
	return d <= daysInMonth(y, m)
}

func daysInMonth(y, m int) int {
	switch m {
	case 4, 6, 9, 11:
		return 30
	case 2:
		if y%400 == 0 || (y%4 == 0 && y%100 != 0) {
			return 29
		}
		return 28
	default:
		return 31
	}
}

// LintCorpus checks cross-version invariants such as non-overlapping effective intervals.
func LintCorpus(docs []*Document) []string {
	byID := map[string][]*Document{}
	for _, d := range docs {
		byID[d.Rulepack.ID] = append(byID[d.Rulepack.ID], d)
	}
	var errs []string
	for id, group := range byID {
		for i := 0; i < len(group); i++ {
			for j := i + 1; j < len(group); j++ {
				a, b := group[i].Rulepack.Effective, group[j].Rulepack.Effective
				if intervalsOverlap(a, b) {
					errs = append(errs, fmt.Sprintf("scheme %q has overlapping effective intervals (%s vs %s)", id, group[i].Rulepack.Version, group[j].Rulepack.Version))
				}
			}
		}
	}
	if len(errs) == 0 {
		errs = append(errs, lintInteractionCycles(docs)...)
	}
	return errs
}

func intervalsOverlap(a, b engine.EffectiveInterval) bool {
	aEnd := "9999-12-31"
	if a.To != nil {
		aEnd = *a.To
	}
	bEnd := "9999-12-31"
	if b.To != nil {
		bEnd = *b.To
	}
	return a.From <= bEnd && b.From <= aEnd
}

func extractIdentifiers(expr string) []string {
	return extractIdentifiersMode(expr, false)
}

func extractVarIdentifiers(expr string) []string {
	return extractIdentifiersMode(expr, true)
}

func extractIdentifiersMode(expr string, skipCalls bool) []string {
	var out []string
	inQuote := byte(0)
	for i := 0; i < len(expr); i++ {
		ch := expr[i]
		if inQuote != 0 {
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' {
			start := i
			for i < len(expr) && ((expr[i] >= 'a' && expr[i] <= 'z') || (expr[i] >= 'A' && expr[i] <= 'Z') || (expr[i] >= '0' && expr[i] <= '9') || expr[i] == '_' || expr[i] == '.') {
				i++
			}
			isCall := false
			if skipCalls {
				j := i
				for j < len(expr) && (expr[j] == ' ' || expr[j] == '\t') {
					j++
				}
				isCall = j < len(expr) && expr[j] == '('
			}
			if !isCall {
				out = append(out, expr[start:i])
			}
			i--
		}
	}
	return out
}

func stripComment(s string) string {
	inSingle, inDouble := false, false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			if inDouble {
				i++
			}
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble {
				return s[:i]
			}
		}
	}
	return s
}

// descriptionBlock consumes raw lines before comment removal or key parsing.
// Return the last consumed index so Load still sees the next sibling.
func descriptionBlock(lines []string, header, parent int, style string) (string, int, error) {
	switch style {
	case "|", "|-", "|+", ">", ">-", ">+":
	default:
		return "", header, fmt.Errorf("unsupported block indicator %q", style)
	}
	var out strings.Builder
	last, base, breaks := header, 0, 0
	previousIndented := false
	for i := header + 1; i < len(lines); i++ {
		line := lines[i]
		if strings.TrimSpace(line) == "" {
			if i < len(lines)-1 {
				breaks++
			}
			last = i
			continue
		}
		indent := countIndent(line)
		if indent <= parent {
			break
		}
		if base == 0 {
			base = indent
		}
		if indent < base {
			return "", header, fmt.Errorf("inconsistent indentation on line %d", i+1)
		}
		// Fold only adjacent ordinary lines. Preserve breaks around indented text.
		if style[0] == '>' && out.Len() > 0 && !previousIndented && indent == base {
			if breaks == 1 {
				out.WriteByte(' ')
			}
			breaks--
		}
		out.WriteString(strings.Repeat("\n", breaks))
		out.WriteString(line[base:])
		previousIndented = indent > base
		last = i
		breaks = 1
		if i == len(lines)-1 {
			breaks = 0
		}
	}
	if strings.HasSuffix(style, "+") {
		out.WriteString(strings.Repeat("\n", breaks))
	} else if !strings.HasSuffix(style, "-") && out.Len() > 0 && breaks > 0 {
		out.WriteByte('\n')
	}
	return out.String(), last, nil
}

func countIndent(s string) int {
	n := 0
	for n < len(s) && s[n] == ' ' {
		n++
	}
	return n
}

func splitKV(s string) (string, string) {
	idx := strings.IndexByte(s, ':')
	if idx < 0 {
		return strings.TrimSpace(s), ""
	}
	return strings.TrimSpace(s[:idx]), strings.TrimSpace(s[idx+1:])
}

func unquote(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

func parseInlineList(s string) []string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "[")
	s = strings.TrimSuffix(s, "]")
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		out = append(out, unquote(p))
	}
	return out
}

func parseYAMLValue(lines []string, startIdx int, parentIndent int) (any, int) {
	first := nextContentLine(lines, startIdx, parentIndent)
	if first < 0 {
		return nil, startIdx - 1
	}
	line := stripComment(lines[first])
	indent := countIndent(line)
	trimmed := strings.TrimSpace(line)
	if indent == parentIndent {
		if strings.HasPrefix(trimmed, "- ") || trimmed == "-" {
			return parseYAMLList(lines, first, indent)
		}
		return nil, startIdx - 1
	}
	return parseYAMLBlock(lines, first, indent)
}

func hasMappingColon(s string) bool {
	inQuote := byte(0)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == ':' && (i+1 == len(s) || s[i+1] == ' ' || s[i+1] == '\t') {
			return true
		}
	}
	return false
}

func parseYAMLBlock(lines []string, startIdx int, minIndent int) (any, int) {
	first := nextContentLine(lines, startIdx, minIndent)
	if first < 0 {
		return nil, startIdx - 1
	}
	baseIndent := countIndent(stripComment(lines[first]))
	trimmed := strings.TrimSpace(stripComment(lines[first]))
	if strings.HasPrefix(trimmed, "- ") || trimmed == "-" {
		return parseYAMLList(lines, first, baseIndent)
	}
	return parseYAMLMap(lines, first, baseIndent)
}

func nextContentLine(lines []string, startIdx int, minIndent int) int {
	for i := startIdx; i < len(lines); i++ {
		line := stripComment(lines[i])
		if strings.TrimSpace(line) == "" {
			continue
		}
		if countIndent(line) < minIndent {
			return -1
		}
		return i
	}
	return -1
}

func parseYAMLMap(lines []string, startIdx int, baseIndent int) (map[string]any, int) {
	out := map[string]any{}
	idx := startIdx
	lastIdx := startIdx - 1
	for idx < len(lines) {
		line := stripComment(lines[idx])
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			idx++
			continue
		}
		indent := countIndent(line)
		if indent < baseIndent {
			break
		}
		k, v := splitKV(trimmed)
		if v == "" {
			val, nextLast := parseYAMLValue(lines, idx+1, indent)
			out[k] = val
			lastIdx = nextLast
			idx = nextLast + 1
			if lastIdx < idx-1 {
				lastIdx = idx - 1
			}
		} else {
			out[k] = parseScalar(v)
			lastIdx = idx
			idx++
		}
	}
	return out, lastIdx
}

func parseYAMLList(lines []string, startIdx int, baseIndent int) ([]any, int) {
	var out []any
	idx := startIdx
	lastIdx := startIdx - 1
	for idx < len(lines) {
		line := stripComment(lines[idx])
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			idx++
			continue
		}
		indent := countIndent(line)
		if indent < baseIndent {
			break
		}
		if !strings.HasPrefix(trimmed, "- ") && trimmed != "-" {
			break
		}
		item := strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))
		if item == "" {
			val, nextLast := parseYAMLBlock(lines, idx+1, indent+1)
			out = append(out, val)
			lastIdx = nextLast
			idx = nextLast + 1
			continue
		}
		if strings.HasPrefix(item, "- ") || item == "-" {
			innerItem := strings.TrimSpace(strings.TrimPrefix(item, "-"))
			innerList := []any{parseScalar(innerItem)}
			lastIdx = idx
			nextIdx := idx + 1
			if more := nextContentLine(lines, nextIdx, indent+1); more >= 0 {
				moreLine := stripComment(lines[more])
				moreTrimmed := strings.TrimSpace(moreLine)
				if strings.HasPrefix(moreTrimmed, "- ") || moreTrimmed == "-" {
					rest, nextLast := parseYAMLList(lines, more, countIndent(moreLine))
					innerList = append(innerList, rest...)
					lastIdx = nextLast
					nextIdx = nextLast + 1
				}
			}
			out = append(out, innerList)
			idx = nextIdx
			continue
		}
		if hasMappingColon(item) {
			k, v := splitKV(item)
			m := map[string]any{}
			lastIdx = idx
			nextIdx := idx + 1
			keyIndent := indent + (len(trimmed) - len(strings.TrimSpace(strings.TrimPrefix(trimmed, "-"))))
			if v == "" {
				val, nextLast := parseYAMLValue(lines, nextIdx, keyIndent)
				m[k] = val
				lastIdx = nextLast
				nextIdx = nextLast + 1
			} else {
				m[k] = parseScalar(v)
			}
			// Read sibling keys of this list-item map.
			if more := nextContentLine(lines, nextIdx, indent+1); more >= 0 {
				rest, nextLast := parseYAMLMap(lines, more, countIndent(stripComment(lines[more])))
				for rk, rv := range rest {
					m[rk] = rv
				}
				lastIdx = nextLast
				nextIdx = nextLast + 1
			}
			out = append(out, m)
			idx = nextIdx
			continue
		}
		out = append(out, parseScalar(item))
		lastIdx = idx
		idx++
	}
	return out, lastIdx
}

func parseScalar(v string) any {
	v = strings.TrimSpace(v)
	if v == "true" {
		return true
	}
	if v == "false" {
		return false
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		return n
	}
	// Decimal-looking scalars become exact engine.Decimal values so authored
	// decimals (0.1, 1.5) never pick up binary floating-point drift and are
	// accepted by toDecimal(). Dates (2026-04-01) never parse as decimals and
	// stay strings. Literals Decimal cannot represent exactly (exponent
	// notation, or more fractional digits than MaxDecimalScale) fall back to
	// float64 so they stay visible to tooling instead of hiding as strings.
	if strings.ContainsAny(v, ".eE") && !isQuoted(v) {
		if d, ok := parseDecimalScalar(v); ok {
			return d
		}
		if f, err := strconv.ParseFloat(v, 64); err == nil {
			return f
		}
	}
	return unquote(v)
}

func isQuoted(v string) bool {
	if len(v) < 2 {
		return false
	}
	q := v[0]
	return (q == '"' || q == '\'') && v[len(v)-1] == q
}

// parseDecimalScalar parses an optionally signed fixed-point literal into an
// exact engine.Decimal. It reports false when the literal is not a plain
// fixed-point number that Decimal can hold.
func parseDecimalScalar(v string) (engine.Decimal, bool) {
	body := v
	neg := false
	if strings.HasPrefix(body, "-") {
		neg = true
		body = body[1:]
	} else if strings.HasPrefix(body, "+") {
		body = body[1:]
	}
	if !strings.Contains(body, ".") || strings.ContainsAny(body, "eE") {
		return engine.Decimal{}, false
	}
	d, err := engine.ParseDecimal(body)
	if err != nil {
		return engine.Decimal{}, false
	}
	if neg {
		d.Scaled = -d.Scaled
	}
	return d, true
}
