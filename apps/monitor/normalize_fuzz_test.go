package monitor

import (
	"encoding/hex"
	"testing"
)

// FuzzNormalizeAndHash ensures HTML normalization and SHA-256 hashing
// remain deterministic and never panic on arbitrary byte sequences.
func FuzzNormalizeAndHash(f *testing.F) {
	f.Add("")
	f.Add("<html><body><script>alert(1)</script><style>.a{}</style><p>Hello   world</p></body></html>")
	f.Add("<div unclosed")
	f.Add("   \n\t  ")
	f.Add("<script>x</script><script>y</script>")

	f.Fuzz(func(t *testing.T, input string) {
		first := NormalizeAndHash(input)
		second := NormalizeAndHash(input)
		if first != second {
			t.Fatalf("NormalizeAndHash is non-deterministic: %q != %q", first, second)
		}
		if len(first) != 64 {
			t.Fatalf("expected 64-char SHA-256 hex digest, got length %d (%q)", len(first), first)
		}
		if _, err := hex.DecodeString(first); err != nil {
			t.Fatalf("expected valid hex digest, got %q: %v", first, err)
		}
	})
}
