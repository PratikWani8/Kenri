package engine

import (
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

// outOfRangeScales covers negative, just-over and huge scales. The huge ones
// would previously make pow10 build a 10^(1<<30)-sized big.Int.
var outOfRangeScales = []int{-1, -MaxDecimalScale, math.MinInt, MaxDecimalScale + 1, 1 << 30, math.MaxInt}

type decimalOp struct {
	name string
	fn   func(a, b Decimal) (Decimal, error)
}

var scaleCheckedOps = []decimalOp{
	{"AddDecimal", AddDecimal},
	{"SubDecimal", SubDecimal},
	{"MulDecimal", MulDecimal},
	{"DivDecimal", DivDecimal},
}

func TestDecimalArithmeticRejectsOutOfRangeScale(t *testing.T) {
	valid := Decimal{Scaled: 15, Scale: 1}
	for _, op := range scaleCheckedOps {
		for _, scale := range outOfRangeScales {
			bad := Decimal{Scaled: 7, Scale: scale}
			for _, args := range [][2]Decimal{{bad, valid}, {valid, bad}, {bad, bad}} {
				start := time.Now()
				got, err := op.fn(args[0], args[1])
				if !errors.Is(err, ErrDecimalScale) {
					t.Fatalf("%s(%v, %v) = %v, %v; want ErrDecimalScale", op.name, args[0], args[1], got, err)
				}
				if got != (Decimal{}) {
					t.Fatalf("%s returned %v alongside an error", op.name, got)
				}
				if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
					t.Fatalf("%s with scale %d took %v; the guard must run before big.Int work", op.name, scale, elapsed)
				}
			}
		}
	}
}

func TestDecimalScaleErrorNamesTheScale(t *testing.T) {
	_, err := DivDecimal(Decimal{Scaled: 1}, Decimal{Scaled: 3, Scale: 1 << 30})
	if err == nil || !strings.Contains(err.Error(), "got 1073741824") || !strings.Contains(err.Error(), "[0, 9]") {
		t.Fatalf("unexpected error text: %v", err)
	}
}

func TestDecimalArithmeticAcceptsBoundaryScales(t *testing.T) {
	zero := Decimal{Scaled: 2, Scale: 0}
	maxScale := Decimal{Scaled: 1, Scale: MaxDecimalScale} // 0.000000001
	cases := []struct {
		name string
		fn   func(a, b Decimal) (Decimal, error)
		want string
	}{
		{"add", AddDecimal, "2.000000001"},
		{"sub", SubDecimal, "1.999999999"},
		{"div", DivDecimal, "2000000000"},
	}
	for _, tc := range cases {
		got, err := tc.fn(zero, maxScale)
		if err != nil || got.String() != tc.want {
			t.Fatalf("%s = %v, %v; want %s", tc.name, got, err, tc.want)
		}
	}
	// 0.000000001 * 2 keeps the maximum scale.
	if got, err := MulDecimal(maxScale, zero); err != nil || got.String() != "0.000000002" {
		t.Fatalf("mul = %v, %v", got, err)
	}
	// Multiplying two max-scale values needs scale 18, which stays an error
	// from the existing result bound, not a scale-guard rejection.
	if _, err := MulDecimal(maxScale, maxScale); err == nil || errors.Is(err, ErrDecimalScale) {
		t.Fatalf("mul of two max-scale values: %v", err)
	}
}

func TestCompareDecimalCheckedRejectsOutOfRangeScale(t *testing.T) {
	valid := Decimal{Scaled: 15, Scale: 1}
	for _, scale := range outOfRangeScales {
		bad := Decimal{Scaled: 7, Scale: scale}
		if _, err := CompareDecimalChecked(bad, valid); !errors.Is(err, ErrDecimalScale) {
			t.Fatalf("CompareDecimalChecked(scale %d) err = %v", scale, err)
		}
		if _, err := CompareDecimalChecked(valid, bad); !errors.Is(err, ErrDecimalScale) {
			t.Fatalf("CompareDecimalChecked(_, scale %d) err = %v", scale, err)
		}
	}
	cmp, err := CompareDecimalChecked(Decimal{Scaled: 15, Scale: 1}, Decimal{Scaled: 150, Scale: 2})
	if err != nil || cmp != 0 {
		t.Fatalf("1.5 vs 1.50 = %d, %v", cmp, err)
	}
}

func TestCompareDecimalIsBoundedAndTotalForOutOfRangeScale(t *testing.T) {
	valid := Decimal{Scaled: 15, Scale: 1}
	huge := Decimal{Scaled: 1, Scale: 1 << 30}
	negative := Decimal{Scaled: 1, Scale: -1}
	start := time.Now()
	if CompareDecimal(valid, huge) != -1 || CompareDecimal(huge, valid) != 1 {
		t.Fatal("valid values must order before invalid ones")
	}
	if CompareDecimal(negative, huge) != -1 || CompareDecimal(huge, negative) != 1 || CompareDecimal(huge, huge) != 0 {
		t.Fatal("invalid values must order deterministically by scale then scaled")
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("CompareDecimal with a huge scale took %v", elapsed)
	}
	// Valid inputs keep exact numeric ordering.
	if CompareDecimal(Decimal{Scaled: 1, Scale: 9}, Decimal{Scaled: 0}) != 1 {
		t.Fatal("0.000000001 must compare above 0")
	}
}

func TestDecimalStringOutOfRangeScaleIsShort(t *testing.T) {
	for _, d := range []Decimal{{Scaled: 7, Scale: 1 << 30}, {Scaled: 7, Scale: math.MaxInt}, {Scaled: 7, Scale: -3}} {
		got := d.String()
		if len(got) > 80 || !strings.HasPrefix(got, "invalid-decimal(") {
			t.Fatalf("String(%+v) = %q", d, got)
		}
	}
	// Trailing zeros still normalize a value back into range.
	if got := (Decimal{Scaled: 1_500_000_000_000, Scale: 12}).String(); got != "1.5" {
		t.Fatalf("normalizable value rendered %q", got)
	}
}

func TestToDecimalRejectsOutOfRangeDecimalInputs(t *testing.T) {
	if _, ok := toDecimal(Decimal{Scaled: 1, Scale: 1 << 30}); ok {
		t.Fatal("toDecimal accepted a huge scale")
	}
	if _, ok := toDecimal(Decimal{Scaled: 1, Scale: -1}); ok {
		t.Fatal("toDecimal accepted a negative scale")
	}
	if d, ok := toDecimal(Decimal{Scaled: 150, Scale: 2}); !ok || d != (Decimal{Scaled: 15, Scale: 1}) {
		t.Fatalf("toDecimal(1.50) = %v, %v", d, ok)
	}
}

// A Go caller passing a raw Decimal input with a huge scale must get a fast
// comparison failure instead of an unbounded big.Int allocation.
func TestEvaluateRejectsOutOfRangeDecimalInput(t *testing.T) {
	cases := map[string]string{
		"comparison": "income <= 1.5",
		"max":        "max(income, 1.5) > 0",
		"arithmetic": "income / 2 > 0",
	}
	for name, expr := range cases {
		t.Run(name, func(t *testing.T) {
			start := time.Now()
			val, err := evalExprForTest(t, expr, map[string]any{"income": Decimal{Scaled: 1, Scale: 1 << 30}})
			if err == nil {
				t.Fatalf("%s accepted a huge-scale input: %v", expr, val)
			}
			if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
				t.Fatalf("%s took %v", expr, elapsed)
			}
		})
	}
}

// FuzzDecimalScale feeds arbitrary, unclamped scales to every exported
// Decimal entry point: out-of-range scales must return ErrDecimalScale, and
// in-range ones must never panic or hit the scale guard.
func FuzzDecimalScale(f *testing.F) {
	f.Add(int64(15), 1, int64(3), 0)
	f.Add(int64(1), MaxDecimalScale, int64(1), MaxDecimalScale)
	f.Add(int64(1), MaxDecimalScale+1, int64(1), 0)
	f.Add(int64(1), -1, int64(1), 0)
	f.Add(int64(7), 1<<30, int64(3), 0)
	f.Add(int64(7), 0, int64(3), math.MaxInt)
	f.Add(int64(math.MinInt64), math.MinInt, int64(-1), 0)
	f.Fuzz(func(t *testing.T, aScaled int64, aScale int, bScaled int64, bScale int) {
		a := Decimal{Scaled: aScaled, Scale: aScale}
		b := Decimal{Scaled: bScaled, Scale: bScale}
		inRange := a.validScale() && b.validScale()
		for _, op := range scaleCheckedOps {
			_, err := op.fn(a, b)
			if inRange == errors.Is(err, ErrDecimalScale) {
				t.Fatalf("%s(%+v, %+v): inRange=%v err=%v", op.name, a, b, inRange, err)
			}
		}
		if _, err := CompareDecimalChecked(a, b); inRange == errors.Is(err, ErrDecimalScale) {
			t.Fatalf("CompareDecimalChecked(%+v, %+v): inRange=%v err=%v", a, b, inRange, err)
		}
		_ = CompareDecimal(a, b)
		if s := a.String(); len(s) > 80 {
			t.Fatalf("String(%+v) is %d bytes", a, len(s))
		}
	})
}
