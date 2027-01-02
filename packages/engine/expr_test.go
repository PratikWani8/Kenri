package engine

import (
	"fmt"
	"strings"
	"testing"
)

var depthErr = fmt.Sprintf("expression exceeds max depth %d", maxExprDepth)

func newTestParser(t *testing.T, src string) *parser {
	t.Helper()
	toks, err := tokenize(src)
	if err != nil {
		t.Fatalf("tokenize: %v", err)
	}
	return &parser{toks: toks}
}

func wantDepthErr(t *testing.T, err error) {
	t.Helper()
	if err == nil || err.Error() != depthErr {
		t.Fatalf("got error %v, want %q", err, depthErr)
	}
}

// The error alone is not enough: without the check in parseNot the same error
// comes back, but only after recursing once per "not".
func TestParseLongNotChainStopsEarly(t *testing.T) {
	p := newTestParser(t, strings.Repeat("not ", 100_000)+"true")
	_, err := p.parseOr(0)
	wantDepthErr(t, err)
	if p.pos > maxExprDepth+1 {
		t.Fatalf("parser consumed %d tokens before failing, want at most %d", p.pos, maxExprDepth+1)
	}
}

func TestParseNotChainBoundary(t *testing.T) {
	if _, err := parseExpr(strings.Repeat("not ", 57) + "true"); err != nil {
		t.Fatalf("57 nots should parse: %v", err)
	}
	_, err := parseExpr(strings.Repeat("not ", 58) + "true")
	wantDepthErr(t, err)
}

func TestParseDeepNestingRejected(t *testing.T) {
	const n = 1000
	for name, src := range map[string]string{
		"brackets":    strings.Repeat("(", n) + "1" + strings.Repeat(")", n),
		"lists":       strings.Repeat("[", n) + "1" + strings.Repeat("]", n),
		"calls":       strings.Repeat("f(", n) + "1" + strings.Repeat(")", n),
		"unary minus": strings.Repeat("-", n) + "1",
		"not bracket": strings.Repeat("not (", n) + "true" + strings.Repeat(")", n),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseExpr(src)
			wantDepthErr(t, err)
		})
	}
}

func TestParseOrdinaryExpressions(t *testing.T) {
	for _, src := range []string{
		"age >= 17 and enrolled",
		"not (a == 1 or b in [1, 2, 3])",
		"years_between(dob, as_of) >= 18",
		"-(a - b) * 2 + c / 4 <= 10",
		"not not true",
	} {
		t.Run(src, func(t *testing.T) {
			if _, err := parseExpr(src); err != nil {
				t.Fatalf("parseExpr: %v", err)
			}
		})
	}
}

func TestParseProductionsCheckDepthFirst(t *testing.T) {
	for name, parse := range map[string]func(*parser, int) (*exprNode, error){
		"parseAnd": (*parser).parseAnd,
		"parseNot": (*parser).parseNot,
		"parseCmp": (*parser).parseCmp,
		"parseAdd": (*parser).parseAdd,
		"parseMul": (*parser).parseMul,
	} {
		t.Run(name, func(t *testing.T) {
			p := newTestParser(t, "not true")
			_, err := parse(p, maxExprDepth+1)
			wantDepthErr(t, err)
			if p.pos != 0 {
				t.Fatalf("consumed %d tokens before the depth check", p.pos)
			}
		})
	}
}
