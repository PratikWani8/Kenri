package engine

import "testing"

func TestParseISODateCalendarBounds(t *testing.T) {
	cases := []struct {
		date    string
		y, m, d int
		valid   bool
	}{
		// Valid dates.
		{"2026-06-15", 2026, 6, 15, true},
		{"2026-04-30", 2026, 4, 30, true},
		{"2026-01-31", 2026, 1, 31, true},
		{"2026-02-28", 2026, 2, 28, true},
		{"2024-02-29", 2024, 2, 29, true},
		// Days that do not exist in the month.
		{"2026-02-30", 0, 0, 0, false},
		{"2026-02-31", 0, 0, 0, false},
		{"2026-04-31", 0, 0, 0, false},
		{"2025-04-31", 0, 0, 0, false},
		// Days and months outside the basic ranges.
		{"2026-01-32", 0, 0, 0, false},
		{"2026-01-00", 0, 0, 0, false},
		{"2026-00-01", 0, 0, 0, false},
		{"2026-13-01", 0, 0, 0, false},
		// Leap-year edge cases.
		{"2026-02-29", 0, 0, 0, false},
		{"2000-02-29", 2000, 2, 29, true},
		{"1900-02-29", 0, 0, 0, false},
	}
	for _, tc := range cases {
		y, m, d, err := parseISODate(tc.date)
		if !tc.valid {
			if err == nil {
				t.Errorf("parseISODate(%q): expected an error, got %d-%d-%d", tc.date, y, m, d)
			}
			continue
		}
		if err != nil {
			t.Errorf("parseISODate(%q): unexpected error: %v", tc.date, err)
			continue
		}
		if y != tc.y || m != tc.m || d != tc.d {
			t.Errorf("parseISODate(%q): expected %d-%d-%d, got %d-%d-%d", tc.date, tc.y, tc.m, tc.d, y, m, d)
		}
	}
}

func TestMonthsBetweenRejectsImpossibleDates(t *testing.T) {
	for _, expr := range []string{
		`months_between("2026-02-31", "2026-03-31")`,
		`months_between("2026-01-01", "2025-04-31")`,
	} {
		ast, err := parseExpr(expr)
		if err != nil {
			t.Fatalf("parse %s: %v", expr, err)
		}
		if _, err := (&evalCtx{env: map[string]any{}}).eval(ast); err == nil {
			t.Errorf("%s: expected an error, got none", expr)
		}
	}
}

func TestMonthsBetweenEdgeCases(t *testing.T) {
	cases := []struct {
		expr string
		want int64
	}{
		{`months_between("2024-02-29", "2025-02-28")`, 11},
		{`months_between("2024-02-29", "2025-03-01")`, 12},
		{`months_between("2024-01-31", "2024-03-31")`, 2},
		{`months_between("2024-01-31", "2024-02-29")`, 0},
	}
	for _, tc := range cases {
		ast, err := parseExpr(tc.expr)
		if err != nil {
			t.Fatalf("parse %s: %v", tc.expr, err)
		}
		kv, err := (&evalCtx{env: map[string]any{}}).eval(ast)
		if err != nil || !kv.known || kv.val.(int64) != tc.want {
			t.Fatalf("%s: expected %d, got %+v (err=%v)", tc.expr, tc.want, kv, err)
		}
	}
}

func TestParseISODateStrictFormat(t *testing.T) {
	valid := []string{"2026-06-01", "2024-02-29", "0001-01-01", "9999-12-31"}
	for _, s := range valid {
		if _, _, _, err := parseISODate(s); err != nil {
			t.Errorf("parseISODate(%q): unexpected error: %v", s, err)
		}
	}

	invalid := []string{
		"2026-6-1",
		"0000-01-01",
		"10000-01-01",
		"+026-06-01",
		"2026-06-01T10:00:00Z",
		"2025-02-29",
	}
	for _, s := range invalid {
		if _, _, _, err := parseISODate(s); err == nil {
			t.Errorf("parseISODate(%q): expected an error", s)
		}
	}
}
