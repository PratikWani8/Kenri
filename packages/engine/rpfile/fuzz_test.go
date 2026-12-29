package rpfile

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const maxFuzzYAMLBytes = 1 << 20 // 1 MiB cap to avoid unbounded resource usage.

func FuzzLoadAndLint(f *testing.F) {
	seeds := [][]byte{
		// Valid minimal YAML
		[]byte(`schema_version: 1
id: fuzz.minimal
version: 0.1.0
status: draft
effective:
  from: "2026-01-01"
inputs:
  - id: age
    type: int
criteria:
  - id: c1
    kind: require
    when: "age >= 18"
tests:
  - name: adult
    as_of: "2026-06-01"
    given:
      age: 20
    expect: eligible
`),
		// Empty document
		[]byte(""),
		// Invalid YAML syntax
		[]byte(":::\n  - [unclosed\n\tbad"),
		// Nested mappings and sequences
		[]byte(`schema_version: 1
id: fuzz.nested
version: 0.1.0
status: draft
effective:
  from: "2026-01-01"
tests:
  - name: nested
    as_of: "2026-06-01"
    given:
      members:
        - name: "A"
          scores:
            - 1
            - 2
      meta:
        flag: true
    expect: needs_info
`),
		// Missing required fields
		[]byte("schema_version: 1\nstatus: draft\n"),
		// Incorrect field types
		[]byte("schema_version: not-an-int\nid: [1, 2, 3]\neffective:\n  from: 12345\n"),
		// Duplicate keys
		[]byte("schema_version: 1\nid: first.id\nid: second.id\neffective:\n  from: \"2026-01-01\"\n  from: \"2026-02-01\"\n"),
		// Large string and unusual Unicode
		[]byte("schema_version: 1\nid: fuzz.unicode\nauthority: \"" + strings.Repeat("अ", 512) + "🚀\u200b\"\neffective:\n  from: \"2026-01-01\"\n"),
		// Malformed and boundary-case structures
		[]byte("id: x\nparameters:\n  - id: p\n    values:\n      - from: 2026-02-30\n        to: 2026-01-01\n        value: \"\"\ncriteria:\n  -\n"),
	}
	for _, s := range seeds {
		f.Add(s)
	}

	dir := f.TempDir()
	path := filepath.Join(dir, "fuzz.yaml")

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > maxFuzzYAMLBytes {
			return
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatalf("write fuzz input: %v", err)
		}
		doc, err := Load(path)
		if err == nil && doc != nil {
			_ = Lint(doc)
		}
	})
}
