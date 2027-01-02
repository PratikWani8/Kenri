package engine

import (
	"fmt"
	"strconv"
	"strings"
	"unicode"
)

const maxExprDepth = 64

type tokKind int

const (
	tokEOF tokKind = iota
	tokIdent
	tokInt
	tokDecimal
	tokString
	tokBool
	tokOp
	tokLParen
	tokRParen
	tokLBracket
	tokRBracket
	tokComma
)

type token struct {
	kind tokKind
	val  string
}

type nodeKind int

const (
	nodeLit nodeKind = iota
	nodeIdent
	nodeList
	nodeUnary
	nodeBinary
	nodeCall
)

type exprNode struct {
	kind  nodeKind
	op    string
	val   any
	left  *exprNode
	right *exprNode
	args  []*exprNode
}

func tokenize(src string) ([]token, error) {
	var toks []token
	i := 0
	for i < len(src) {
		ch := src[i]
		if unicode.IsSpace(rune(ch)) {
			i++
			continue
		}
		switch ch {
		case '(':
			toks = append(toks, token{kind: tokLParen, val: "("})
			i++
		case ')':
			toks = append(toks, token{kind: tokRParen, val: ")"})
			i++
		case '[':
			toks = append(toks, token{kind: tokLBracket, val: "["})
			i++
		case ']':
			toks = append(toks, token{kind: tokRBracket, val: "]"})
			i++
		case ',':
			toks = append(toks, token{kind: tokComma, val: ","})
			i++
		case '+', '-', '*', '/':
			toks = append(toks, token{kind: tokOp, val: string(ch)})
			i++
		case '=', '!', '<', '>':
			if i+1 < len(src) && src[i+1] == '=' {
				toks = append(toks, token{kind: tokOp, val: src[i : i+2]})
				i += 2
			} else if ch == '<' || ch == '>' {
				toks = append(toks, token{kind: tokOp, val: string(ch)})
				i++
			} else {
				return nil, fmt.Errorf("unexpected operator %q", ch)
			}
		case '"', '\'':
			quote := ch
			i++
			start := i
			for i < len(src) && src[i] != quote {
				i++
			}
			if i >= len(src) {
				return nil, fmt.Errorf("unterminated string literal")
			}
			toks = append(toks, token{kind: tokString, val: src[start:i]})
			i++
		default:
			if unicode.IsDigit(rune(ch)) || (ch == '.' && i+1 < len(src) && unicode.IsDigit(rune(src[i+1]))) {
				start := i
				for i < len(src) && unicode.IsDigit(rune(src[i])) {
					i++
				}
				kind := tokInt
				if i < len(src) && src[i] == '.' {
					kind = tokDecimal
					i++
					if i >= len(src) || !unicode.IsDigit(rune(src[i])) {
						return nil, fmt.Errorf("malformed decimal literal %q: digits required after '.'", src[start:i])
					}
					for i < len(src) && unicode.IsDigit(rune(src[i])) {
						i++
					}
				}
				if i < len(src) && (src[i] == '.' || unicode.IsLetter(rune(src[i])) || src[i] == '_') {
					return nil, fmt.Errorf("malformed numeric literal near %q", src[start:i+1])
				}
				toks = append(toks, token{kind: kind, val: src[start:i]})
			} else if unicode.IsLetter(rune(ch)) || ch == '_' {
				start := i
				for i < len(src) && (unicode.IsLetter(rune(src[i])) || unicode.IsDigit(rune(src[i])) || src[i] == '_' || src[i] == '.') {
					i++
				}
				word := src[start:i]
				switch word {
				case "true", "false":
					toks = append(toks, token{kind: tokBool, val: word})
				case "and", "or", "not", "in":
					toks = append(toks, token{kind: tokOp, val: word})
				default:
					toks = append(toks, token{kind: tokIdent, val: word})
				}
			} else {
				return nil, fmt.Errorf("unexpected character %q", ch)
			}
		}
	}
	toks = append(toks, token{kind: tokEOF})
	return toks, nil
}

type parser struct {
	toks []token
	pos  int
}

func parseExpr(src string) (*exprNode, error) {
	toks, err := tokenize(src)
	if err != nil {
		return nil, err
	}
	p := &parser{toks: toks}
	n, err := p.parseOr(0)
	if err != nil {
		return nil, err
	}
	if p.peek().kind != tokEOF {
		return nil, fmt.Errorf("unexpected trailing token %q", p.peek().val)
	}
	return n, nil
}

func (p *parser) peek() token { return p.toks[p.pos] }
func (p *parser) next() token {
	t := p.toks[p.pos]
	if p.pos < len(p.toks)-1 {
		p.pos++
	}
	return t
}

// checkDepth must run before a production consumes a token, so a long chain
// such as "not not not ..." stops at the limit instead of growing the stack.
func checkDepth(depth int) error {
	if depth > maxExprDepth {
		return fmt.Errorf("expression exceeds max depth %d", maxExprDepth)
	}
	return nil
}

func (p *parser) parseOr(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	left, err := p.parseAnd(depth + 1)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokOp && p.peek().val == "or" {
		p.next()
		right, err := p.parseAnd(depth + 1)
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: nodeBinary, op: "or", left: left, right: right}
	}
	return left, nil
}

func (p *parser) parseAnd(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	left, err := p.parseNot(depth + 1)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokOp && p.peek().val == "and" {
		p.next()
		right, err := p.parseNot(depth + 1)
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: nodeBinary, op: "and", left: left, right: right}
	}
	return left, nil
}

func (p *parser) parseNot(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	if p.peek().kind == tokOp && p.peek().val == "not" {
		p.next()
		operand, err := p.parseNot(depth + 1)
		if err != nil {
			return nil, err
		}
		return &exprNode{kind: nodeUnary, op: "not", left: operand}, nil
	}
	return p.parseCmp(depth + 1)
}

func (p *parser) parseCmp(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	left, err := p.parseAdd(depth + 1)
	if err != nil {
		return nil, err
	}
	if p.peek().kind == tokOp {
		switch p.peek().val {
		case "==", "!=", "<", "<=", ">", ">=", "in":
			op := p.next().val
			right, err := p.parseAdd(depth + 1)
			if err != nil {
				return nil, err
			}
			return &exprNode{kind: nodeBinary, op: op, left: left, right: right}, nil
		}
	}
	return left, nil
}

func (p *parser) parseAdd(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	left, err := p.parseMul(depth + 1)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokOp && (p.peek().val == "+" || p.peek().val == "-") {
		op := p.next().val
		right, err := p.parseMul(depth + 1)
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: nodeBinary, op: op, left: left, right: right}
	}
	return left, nil
}

func (p *parser) parseMul(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	left, err := p.parseUnary(depth + 1)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokOp && (p.peek().val == "*" || p.peek().val == "/") {
		op := p.next().val
		right, err := p.parseUnary(depth + 1)
		if err != nil {
			return nil, err
		}
		left = &exprNode{kind: nodeBinary, op: op, left: left, right: right}
	}
	return left, nil
}

// parseUnary handles prefix minus (and plus) so -5, -income_offset and
// -(a - b) work anywhere a primary does, binding tighter than * and /.
func (p *parser) parseUnary(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	if p.peek().kind == tokOp && (p.peek().val == "-" || p.peek().val == "+") {
		op := p.next().val
		operand, err := p.parseUnary(depth + 1)
		if err != nil {
			return nil, err
		}
		if op == "+" {
			return operand, nil
		}
		return &exprNode{kind: nodeUnary, op: "-", left: operand}, nil
	}
	return p.parsePrimary(depth + 1)
}

func (p *parser) parsePrimary(depth int) (*exprNode, error) {
	if err := checkDepth(depth); err != nil {
		return nil, err
	}
	t := p.next()
	switch t.kind {
	case tokInt:
		v, err := strconv.ParseInt(t.val, 10, 64)
		if err != nil {
			return nil, err
		}
		return &exprNode{kind: nodeLit, val: v}, nil
	case tokDecimal:
		v, err := ParseDecimal(t.val)
		if err != nil {
			return nil, err
		}
		// Keep Decimal even for 3.0 so 1.0 / 4 stays decimal division.
		return &exprNode{kind: nodeLit, val: v}, nil
	case tokString:
		return &exprNode{kind: nodeLit, val: t.val}, nil
	case tokBool:
		return &exprNode{kind: nodeLit, val: t.val == "true"}, nil
	case tokIdent:
		if p.peek().kind == tokLParen {
			p.next()
			var args []*exprNode
			if p.peek().kind != tokRParen {
				for {
					arg, err := p.parseOr(depth + 1)
					if err != nil {
						return nil, err
					}
					args = append(args, arg)
					if p.peek().kind != tokComma {
						break
					}
					p.next()
				}
			}
			if p.next().kind != tokRParen {
				return nil, fmt.Errorf("expected ')' in call to %s", t.val)
			}
			return &exprNode{kind: nodeCall, op: strings.ToLower(t.val), args: args}, nil
		}
		return &exprNode{kind: nodeIdent, val: t.val}, nil
	case tokLParen:
		inner, err := p.parseOr(depth + 1)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokRParen {
			return nil, fmt.Errorf("expected ')'")
		}
		return inner, nil
	case tokLBracket:
		var items []*exprNode
		if p.peek().kind != tokRBracket {
			for {
				item, err := p.parseOr(depth + 1)
				if err != nil {
					return nil, err
				}
				items = append(items, item)
				if p.peek().kind != tokComma {
					break
				}
				p.next()
			}
		}
		if p.next().kind != tokRBracket {
			return nil, fmt.Errorf("expected ']'")
		}
		return &exprNode{kind: nodeList, args: items}, nil
	default:
		return nil, fmt.Errorf("unexpected token %q", t.val)
	}
}
