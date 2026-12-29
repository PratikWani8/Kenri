package wasmbridge

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/SynthReaper/Kenri/packages/engine"
)

func rulepackJSONForCacheTest(t testing.TB, id string) []byte {
	t.Helper()
	rp := sampleRulepackForWasmTest()
	rp.ID = id
	raw, err := json.Marshal(rp)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestCompiledCacheReusesSameJSONWithoutRecompiling(t *testing.T) {
	cache := newCompiledCache(maxCachedRulepacks)
	raw := rulepackJSONForCacheTest(t, "test.scheme.cache-reuse")
	first, err := cache.getOrCompile(raw)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		again, err := cache.getOrCompile(raw)
		if err != nil {
			t.Fatal(err)
		}
		if again != first {
			t.Fatal("expected the same cached *CompiledRulepack")
		}
	}
	if got := cache.compileCount(); got != 1 {
		t.Fatalf("expected exactly 1 compile for repeated JSON, got %d", got)
	}
	other, err := cache.getOrCompile(rulepackJSONForCacheTest(t, "test.scheme.cache-other"))
	if err != nil {
		t.Fatal(err)
	}
	if other == first {
		t.Fatal("different rulepack JSON must not share a cache entry")
	}
	if got := cache.compileCount(); got != 2 {
		t.Fatalf("expected 2 compiles for two distinct rulepacks, got %d", got)
	}
}

func TestCompiledCacheEvictsLeastRecentlyUsed(t *testing.T) {
	cache := newCompiledCache(2)
	rawA := rulepackJSONForCacheTest(t, "test.scheme.cache-a")
	rawB := rulepackJSONForCacheTest(t, "test.scheme.cache-b")
	rawC := rulepackJSONForCacheTest(t, "test.scheme.cache-c")
	for _, raw := range [][]byte{rawA, rawB, rawA, rawC} {
		if _, err := cache.getOrCompile(raw); err != nil {
			t.Fatal(err)
		}
	}
	if got := cache.len(); got != 2 {
		t.Fatalf("expected cache length 2, got %d", got)
	}
	if _, _, hit := cache.lookup(rawB); hit {
		t.Fatal("expected least recently used entry B to be evicted")
	}
	if _, _, hit := cache.lookup(rawA); !hit {
		t.Fatal("expected recently used entry A to remain cached")
	}
	if _, _, hit := cache.lookup(rawC); !hit {
		t.Fatal("expected newest entry C to remain cached")
	}
}

func TestCompiledCacheIsBoundedAt64(t *testing.T) {
	if maxCachedRulepacks != 64 {
		t.Fatalf("expected cache bound 64, got %d", maxCachedRulepacks)
	}
	cache := newCompiledCache(maxCachedRulepacks)
	first := rulepackJSONForCacheTest(t, "test.scheme.cache-000")
	for i := 0; i <= maxCachedRulepacks; i++ {
		raw := rulepackJSONForCacheTest(t, fmt.Sprintf("test.scheme.cache-%03d", i))
		if _, err := cache.getOrCompile(raw); err != nil {
			t.Fatal(err)
		}
	}
	if got := cache.len(); got != maxCachedRulepacks {
		t.Fatalf("expected cache length %d, got %d", maxCachedRulepacks, got)
	}
	if _, _, hit := cache.lookup(first); hit {
		t.Fatal("expected oldest entry to be evicted beyond the bound")
	}
}

func TestCompiledCacheConcurrentSameJSONCompilesOnce(t *testing.T) {
	cache := newCompiledCache(maxCachedRulepacks)
	raw := rulepackJSONForCacheTest(t, "test.scheme.cache-concurrent")
	const workers = 16
	results := make([]*engine.CompiledRulepack, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = cache.getOrCompile(raw)
		}(i)
	}
	wg.Wait()
	for i := 0; i < workers; i++ {
		if errs[i] != nil {
			t.Fatal(errs[i])
		}
		if results[i] != results[0] {
			t.Fatal("expected all concurrent callers to share one compilation")
		}
	}
	if got := cache.compileCount(); got != 1 {
		t.Fatalf("expected exactly 1 compile under concurrency, got %d", got)
	}
}

func TestScreenJSONRepeatedCallsAndJurisdictionFilter(t *testing.T) {
	us := sampleRulepackForWasmTest()
	us.ID = "test.scheme.cache-screen-us"
	ca := sampleRulepackForWasmTest()
	ca.ID = "test.scheme.cache-screen-ca"
	ca.Jurisdiction = "ca"
	// Invalid criterion in another jurisdiction must not be compiled (and
	// therefore must not error) when screening only "us".
	ca.Criteria[0].When = "income <="
	raw, err := json.Marshal([]*engine.Rulepack{us, ca})
	if err != nil {
		t.Fatal(err)
	}
	for _, explicitOnly := range []bool{true, false} {
		first := ScreenJSON(string(raw), "us", `{"income":500}`, "2026-06-15", "", explicitOnly)
		second := ScreenJSON(string(raw), "us", `{"income":500}`, "2026-06-15", "", explicitOnly)
		if strings.Contains(first, `"error"`) {
			t.Fatalf("explicitOnly=%v: unexpected error: %s", explicitOnly, first)
		}
		if first != second {
			t.Fatalf("explicitOnly=%v: repeated ScreenJSON differs:\n%s\n%s", explicitOnly, first, second)
		}
		var decisions []engine.Decision
		if err := json.Unmarshal([]byte(first), &decisions); err != nil {
			t.Fatal(err)
		}
		if len(decisions) != 1 {
			t.Fatalf("explicitOnly=%v: expected 1 US decision, got %d", explicitOnly, len(decisions))
		}
	}
	if got := ScreenJSON(`[null]`, "us", `{}`, "2026-06-15", "", true); !strings.Contains(got, "rulepack entry must not be null") {
		t.Fatalf("expected null-entry error, got %s", got)
	}
}

var benchmarkSink string

// BenchmarkEvalJSONRepeatedCached measures the repeated-call path: after
// warm-up every iteration is a cache hit, so no rulepack JSON decoding or
// expression parsing happens (compile count is asserted in
// TestCompiledCacheReusesSameJSONWithoutRecompiling).
func BenchmarkEvalJSONRepeatedCached(b *testing.B) {
	raw := string(rulepackJSONForCacheTest(b, "test.scheme.cache-bench-eval"))
	benchmarkSink = EvalJSON(raw, `{"income":500}`, "2026-06-15", "")
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkSink = EvalJSON(raw, `{"income":500}`, "2026-06-15", "")
	}
}

// BenchmarkEvalJSONCompileEachTime is the uncached baseline: decode and
// compile the rulepack on every iteration, as EvalJSON did before caching.
func BenchmarkEvalJSONCompileEachTime(b *testing.B) {
	raw := rulepackJSONForCacheTest(b, "test.scheme.cache-bench-uncached")
	in := engine.Inputs{"income": 500}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		var rp engine.Rulepack
		if err := json.Unmarshal(raw, &rp); err != nil {
			b.Fatal(err)
		}
		dec, err := engine.Evaluate(&rp, in, "2026-06-15", engine.Options{})
		if err != nil {
			b.Fatal(err)
		}
		benchmarkSink = fmt.Sprint(dec)
	}
}

func BenchmarkScreenJSONRepeatedCached(b *testing.B) {
	rp := sampleRulepackForWasmTest()
	rp.ID = "test.scheme.cache-bench-screen"
	rawBytes, err := json.Marshal([]*engine.Rulepack{rp})
	if err != nil {
		b.Fatal(err)
	}
	raw := string(rawBytes)
	benchmarkSink = ScreenJSON(raw, "us", `{"income":500}`, "2026-06-15", "", true)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkSink = ScreenJSON(raw, "us", `{"income":500}`, "2026-06-15", "", true)
	}
}
func TestScreenJSONErrorPrecedencePreserved(t *testing.T) {
	// A malformed entry outranks an earlier null entry.
	if got := ScreenJSON(`[null,1]`, "us", `{}`, "2026-06-15", "", true); !strings.Contains(got, "invalid rulepacks json") {
		t.Fatalf("expected invalid rulepacks json, got %s", got)
	}
	// The first pack's evaluation error surfaces before the second
	// pack's compile error, in both screening modes.
	first := sampleRulepackForWasmTest()
	first.ID = "test.scheme.cache-order-first"
	first.Criteria[0].When = "1"
	second := sampleRulepackForWasmTest()
	second.ID = "test.scheme.cache-order-second"
	second.Criteria[0].When = ""
	raw, err := json.Marshal([]*engine.Rulepack{first, second})
	if err != nil {
		t.Fatal(err)
	}
	for _, explicitOnly := range []bool{true, false} {
		got := ScreenJSON(string(raw), "us", `{"income":500}`, "2026-06-15", "", explicitOnly)
		if !strings.Contains(got, "must evaluate to bool") {
			t.Fatalf("explicitOnly=%v: expected first pack evaluation error, got %s", explicitOnly, got)
		}
	}
}
