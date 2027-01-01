package engine

import (
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
)

// Money represents an exact minor-unit monetary amount with an ISO 4217 currency code.
type Money struct {
	Amount   int64  `json:"amount"`
	Currency string `json:"currency"`
}

func asMoney(v any) (Money, bool) {
	switch m := v.(type) {
	case Money:
		return m, true
	case *Money:
		if m == nil {
			return Money{}, false
		}
		return *m, true
	case map[string]any:
		rawAmt, hasAmt := m["amount"]
		rawCur, hasCur := m["currency"]
		if !hasAmt || !hasCur {
			return Money{}, false
		}
		amt, ok := toInt64(rawAmt)
		if !ok {
			return Money{}, false
		}
		cur, ok := rawCur.(string)
		if !ok {
			return Money{}, false
		}
		return Money{Amount: amt, Currency: cur}, true
	default:
		return Money{}, false
	}
}

// Decimal represents a fixed-point decimal value scaled by 10^Scale (no IEEE-754 floats).
type Decimal struct {
	Scaled int64 `json:"scaled"`
	Scale  int   `json:"scale"`
}

// CompareMoney compares two Money values and returns an error on currency mismatch (ADR-0004).
func CompareMoney(a, b Money) (int, error) {
	if strings.TrimSpace(a.Currency) == "" || strings.TrimSpace(b.Currency) == "" {
		return 0, fmt.Errorf("missing currency code")
	}
	if !strings.EqualFold(a.Currency, b.Currency) {
		return 0, fmt.Errorf("currency mismatch: %s vs %s", a.Currency, b.Currency)
	}
	switch {
	case a.Amount < b.Amount:
		return -1, nil
	case a.Amount > b.Amount:
		return 1, nil
	default:
		return 0, nil
	}
}

// MaxDecimalScale bounds authored decimal literals so scaled values stay in int64.
// It also bounds every Decimal the exported arithmetic accepts: scales outside
// [0, MaxDecimalScale] are rejected before any big.Int work, because a huge
// Scale would make pow10 allocate without limit and a negative one would be
// silently treated as 10^0.
const MaxDecimalScale = 9

// ErrDecimalScale reports a Decimal whose Scale is outside [0, MaxDecimalScale].
var ErrDecimalScale = fmt.Errorf("decimal scale out of range [0, %d]", MaxDecimalScale)

// validScale reports whether d.Scale is within [0, MaxDecimalScale].
func (d Decimal) validScale() bool {
	return d.Scale >= 0 && d.Scale <= MaxDecimalScale
}

func checkDecimalScale(ds ...Decimal) error {
	for _, d := range ds {
		if !d.validScale() {
			return fmt.Errorf("%w: got %d", ErrDecimalScale, d.Scale)
		}
	}
	return nil
}

// ParseDecimal parses a fixed-point literal such as "12", "12.5" or ".5"
// into a Decimal. It never goes through float64, so 0.1 stays exact.
func ParseDecimal(s string) (Decimal, error) {
	if s == "" {
		return Decimal{}, fmt.Errorf("empty decimal literal")
	}
	intPart, fracPart, hasDot := strings.Cut(s, ".")
	if strings.Contains(fracPart, ".") {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	if hasDot && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q: digits required after '.'", s)
	}
	if intPart == "" && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	for _, part := range []string{intPart, fracPart} {
		for _, r := range part {
			if r < '0' || r > '9' {
				return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
			}
		}
	}
	fracPart = strings.TrimRight(fracPart, "0")
	if len(fracPart) > MaxDecimalScale {
		return Decimal{}, fmt.Errorf("decimal literal %q exceeds max scale %d", s, MaxDecimalScale)
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return Decimal{Scaled: 0, Scale: 0}, nil
	}
	scaled, ok := new(big.Int).SetString(digits, 10)
	if !ok || !scaled.IsInt64() {
		return Decimal{}, fmt.Errorf("decimal literal %q out of range", s)
	}
	return Decimal{Scaled: scaled.Int64(), Scale: len(fracPart)}.Normalize(), nil
}

// Normalize strips trailing fractional zeros (1.50 -> 1.5, 3.0 -> 3).
func (d Decimal) Normalize() Decimal {
	for d.Scale > 0 && d.Scaled%10 == 0 {
		d.Scaled /= 10
		d.Scale--
	}
	if d.Scaled == 0 {
		d.Scale = 0
	}
	return d
}

// Neg returns -d.
func (d Decimal) Neg() (Decimal, error) {
	if d.Scaled == math.MinInt64 {
		return Decimal{}, fmt.Errorf("decimal negation overflow")
	}
	return Decimal{Scaled: -d.Scaled, Scale: d.Scale}, nil
}

// String renders the exact fixed-point value, e.g. Decimal{15, 1} -> "1.5".
// A Decimal with an out-of-range Scale renders as a short marker instead of
// padding Scale zeros.
func (d Decimal) String() string {
	d = d.Normalize()
	if !d.validScale() {
		return fmt.Sprintf("invalid-decimal(scaled=%d,scale=%d)", d.Scaled, d.Scale)
	}
	if d.Scale == 0 {
		return strconv.FormatInt(d.Scaled, 10)
	}
	sign := ""
	scaled := d.Scaled
	if scaled < 0 {
		sign, scaled = "-", -scaled
	}
	digits := strconv.FormatInt(scaled, 10)
	for len(digits) <= d.Scale {
		digits = "0" + digits
	}
	return sign + digits[:len(digits)-d.Scale] + "." + digits[len(digits)-d.Scale:]
}

func decimalFromInt(v int64) Decimal { return Decimal{Scaled: v, Scale: 0} }

// parseSignedDecimal parses an optional leading '-' followed by a fixed-point
// or exponent-form decimal literal, preserving exact precision without float64.
// Trailing fractional zeros are stripped and the sign is applied before
// checking int64 range bounds (so math.MinInt64 is accepted).
func parseSignedDecimal(s string) (Decimal, error) {
	if s == "" {
		return Decimal{}, fmt.Errorf("empty decimal literal")
	}
	neg := false
	if s[0] == '-' {
		neg = true
		s = s[1:]
	}
	if s == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", "-")
	}
	mantissa := s
	exp := 0
	if idx := strings.IndexAny(s, "eE"); idx >= 0 {
		mantissa = s[:idx]
		expStr := s[idx+1:]
		if expStr == "" {
			return Decimal{}, fmt.Errorf("malformed decimal exponent in %q", s)
		}
		parsedExp, err := strconv.Atoi(expStr)
		if err != nil {
			return Decimal{}, fmt.Errorf("malformed decimal exponent in %q", s)
		}
		exp = parsedExp
	}
	intPart, fracPart, hasDot := strings.Cut(mantissa, ".")
	if strings.Contains(fracPart, ".") {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	if hasDot && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q: digits required after '.'", s)
	}
	if intPart == "" && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	for _, part := range []string{intPart, fracPart} {
		for _, r := range part {
			if r < '0' || r > '9' {
				return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
			}
		}
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return Decimal{Scaled: 0, Scale: 0}, nil
	}
	scaled, ok := new(big.Int).SetString(digits, 10)
	if !ok {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	if neg {
		scaled.Neg(scaled)
	}
	// Bound exp so the scale arithmetic below cannot overflow int.
	if exp > 1<<30 || exp < -(1<<30) {
		return Decimal{}, fmt.Errorf("decimal result out of range")
	}
	scale := len(fracPart) - exp
	if scale < 0 {
		if len(digits)-scale > 19 {
			return Decimal{}, fmt.Errorf("decimal result out of range")
		}
		scaled.Mul(scaled, pow10(-scale))
		scale = 0
	}
	return decimalFromBig(scaled, scale)
}

// toDecimal converts int/int64/Decimal, json.Number, and finite float64
// expression values into exact Decimal values. json.Number is parsed directly
// without passing through float64.
func toDecimal(v any) (Decimal, bool) {
	switch n := v.(type) {
	case Decimal:
		// A Decimal built outside the parsers (e.g. a Go caller's Inputs) must
		// still respect the scale bound before it reaches comparisons.
		if !n.validScale() {
			return Decimal{}, false
		}
		return n.Normalize(), true
	case int:
		return decimalFromInt(int64(n)), true
	case int64:
		return decimalFromInt(n), true
	case json.Number:
		d, err := parseSignedDecimal(n.String())
		return d, err == nil
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return Decimal{}, false
		}
		d, err := parseSignedDecimal(strconv.FormatFloat(n, 'f', -1, 64))
		return d, err == nil
	default:
		return Decimal{}, false
	}
}

func pow10(n int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil)
}

func (d Decimal) scaledAt(scale int) *big.Int {
	return new(big.Int).Mul(big.NewInt(d.Scaled), pow10(scale-d.Scale))
}

func decimalFromBig(scaled *big.Int, scale int) (Decimal, error) {
	if scaled.Sign() == 0 {
		return Decimal{Scaled: 0, Scale: 0}, nil
	}
	ten := big.NewInt(10)
	rem := new(big.Int)
	q := new(big.Int)
	// Strip redundant trailing fractional zeros before checking int64 bounds.
	for scale > 0 {
		q.QuoRem(scaled, ten, rem)
		if rem.Sign() != 0 {
			break
		}
		scaled, q = q, scaled
		scale--
	}
	if scale > MaxDecimalScale {
		return Decimal{}, fmt.Errorf("decimal result exceeds max scale %d", MaxDecimalScale)
	}
	if !scaled.IsInt64() {
		return Decimal{}, fmt.Errorf("decimal result out of range")
	}
	return Decimal{Scaled: scaled.Int64(), Scale: scale}, nil
}

// CompareDecimalChecked returns -1, 0 or 1 comparing exact fixed-point
// values, or an error wrapping ErrDecimalScale if either Scale is out of range.
func CompareDecimalChecked(a, b Decimal) (int, error) {
	if err := checkDecimalScale(a, b); err != nil {
		return 0, err
	}
	scale := max(a.Scale, b.Scale)
	return a.scaledAt(scale).Cmp(b.scaledAt(scale)), nil
}

// CompareDecimal returns -1, 0 or 1 comparing exact fixed-point values. It
// keeps its error-free signature for sort comparators, so both operands must
// have a Scale in [0, MaxDecimalScale] (as every parsed value does). For an
// out-of-range operand it does no big.Int work: it returns a deterministic
// but not numerically meaningful order (valid before invalid, then by Scale
// and Scaled). Use CompareDecimalChecked to detect that case.
func CompareDecimal(a, b Decimal) int {
	if cmp, err := CompareDecimalChecked(a, b); err == nil {
		return cmp
	}
	av, bv := a.validScale(), b.validScale()
	switch {
	case av != bv:
		if av {
			return -1
		}
		return 1
	case a.Scale != b.Scale:
		if a.Scale < b.Scale {
			return -1
		}
		return 1
	case a.Scaled < b.Scaled:
		return -1
	case a.Scaled > b.Scaled:
		return 1
	default:
		return 0
	}
}

// AddDecimal / SubDecimal / MulDecimal are exact; results that would
// overflow the int64 scaled representation return an error instead of wrapping.
// Operands with a Scale outside [0, MaxDecimalScale] return an error wrapping
// ErrDecimalScale before any big.Int work.
func AddDecimal(a, b Decimal) (Decimal, error) {
	if err := checkDecimalScale(a, b); err != nil {
		return Decimal{}, err
	}
	scale := max(a.Scale, b.Scale)
	return decimalFromBig(new(big.Int).Add(a.scaledAt(scale), b.scaledAt(scale)), scale)
}

func SubDecimal(a, b Decimal) (Decimal, error) {
	if err := checkDecimalScale(a, b); err != nil {
		return Decimal{}, err
	}
	scale := max(a.Scale, b.Scale)
	return decimalFromBig(new(big.Int).Sub(a.scaledAt(scale), b.scaledAt(scale)), scale)
}

func MulDecimal(a, b Decimal) (Decimal, error) {
	if err := checkDecimalScale(a, b); err != nil {
		return Decimal{}, err
	}
	prod := new(big.Int).Mul(big.NewInt(a.Scaled), big.NewInt(b.Scaled))
	return decimalFromBig(prod, a.Scale+b.Scale)
}

// DivDecimal divides exactly when the quotient terminates within
// MaxDecimalScale fractional digits; otherwise it rounds half-to-even
// at MaxDecimalScale digits rather than using float64.
func DivDecimal(a, b Decimal) (Decimal, error) {
	if err := checkDecimalScale(a, b); err != nil {
		return Decimal{}, err
	}
	if b.Scaled == 0 {
		return Decimal{}, fmt.Errorf("division by zero")
	}
	// value = a.Scaled/b.Scaled * 10^(b.Scale-a.Scale); compute at target scale.
	target := MaxDecimalScale
	num := new(big.Int).Mul(big.NewInt(a.Scaled), pow10(b.Scale+target))
	den := new(big.Int).Mul(big.NewInt(b.Scaled), pow10(a.Scale))
	q, r := new(big.Int).QuoRem(num, den, new(big.Int))
	// Round half-to-even on the remainder (sign-aware via absolute values).
	twice := new(big.Int).Mul(new(big.Int).Abs(r), big.NewInt(2))
	cmp := twice.Cmp(new(big.Int).Abs(den))
	if cmp > 0 || (cmp == 0 && q.Bit(0) == 1) {
		if (num.Sign() < 0) != (den.Sign() < 0) {
			q.Sub(q, big.NewInt(1))
		} else {
			q.Add(q, big.NewInt(1))
		}
	}
	return decimalFromBig(q, target)
}

// decimalArith applies + - * / to two expression values, returning a Decimal
// so whole-number intermediates preserve decimal arithmetic semantics.
func decimalArith(op string, lv, rv any) (any, error) {
	a, aok := toDecimal(lv)
	b, bok := toDecimal(rv)
	if !aok || !bok {
		return nil, fmt.Errorf("arithmetic %s requires numbers", op)
	}
	var (
		res Decimal
		err error
	)
	switch op {
	case "+":
		res, err = AddDecimal(a, b)
	case "-":
		res, err = SubDecimal(a, b)
	case "*":
		res, err = MulDecimal(a, b)
	case "/":
		res, err = DivDecimal(a, b)
	default:
		return nil, fmt.Errorf("unsupported operator %s", op)
	}
	if err != nil {
		return nil, err
	}
	return res, nil
}
