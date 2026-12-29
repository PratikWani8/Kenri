package wasmbridge

import (
	"container/list"
	"crypto/sha256"
	"encoding/json"
	"sync"

	"github.com/SynthReaper/Kenri/packages/engine"
)

// maxCachedRulepacks bounds the shared compiled-rulepack cache. A WASM
// session typically reuses a handful of rulepacks; 64 leaves room for
// screening many schemes without retaining every pack ever seen.
const maxCachedRulepacks = 64

// compiledCache is a bounded LRU cache of compiled rulepacks keyed by the
// SHA-256 of the exact rulepack JSON bytes. A hit skips both JSON decoding
// and engine.Compile (expression parsing) on repeated bridge calls.
//
// The key is the raw JSON, not a canonical form: semantically identical
// JSON with different whitespace or key order occupies separate entries.
// That keeps keying cheap and exact, at the cost of an occasional duplicate.
//
// All methods are safe for concurrent use. CompiledRulepack is documented
// as safe for concurrent Evaluate/Simulate, so a cached entry may be shared
// across goroutines. Callers must not mutate the Rulepack behind a cached
// entry; the bridge only reads it.
type compiledCache struct {
	mu       sync.Mutex
	capacity int
	order    *list.List // front is most recently used
	entries  map[[sha256.Size]byte]*list.Element
	compiles int // engine.Compile calls made; asserted in tests
}

type compiledEntry struct {
	key      [sha256.Size]byte
	compiled *engine.CompiledRulepack
}

var sharedCompiledCache = newCompiledCache(maxCachedRulepacks)

func newCompiledCache(capacity int) *compiledCache {
	if capacity < 1 {
		capacity = 1
	}
	return &compiledCache{
		capacity: capacity,
		order:    list.New(),
		entries:  make(map[[sha256.Size]byte]*list.Element, capacity),
	}
}

// lookup returns the cached compilation for raw rulepack JSON, marking it
// most recently used. The returned key identifies raw for a later store.
func (c *compiledCache) lookup(raw []byte) ([sha256.Size]byte, *engine.CompiledRulepack, bool) {
	key := sha256.Sum256(raw)
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[key]; ok {
		c.order.MoveToFront(el)
		return key, el.Value.(*compiledEntry).compiled, true
	}
	return key, nil, false
}

// store compiles rp and caches it under key, evicting least recently used
// entries beyond capacity. Compilation happens under the lock so concurrent
// calls for the same JSON compile exactly once; Compile is bounded
// expression parsing, and the WASM bridge is single-threaded in practice.
// If another goroutine stored the same key first, that entry is returned.
func (c *compiledCache) store(key [sha256.Size]byte, rp *engine.Rulepack) (*engine.CompiledRulepack, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.entries[key]; ok {
		c.order.MoveToFront(el)
		return el.Value.(*compiledEntry).compiled, nil
	}
	c.compiles++
	compiled, err := engine.Compile(rp)
	if err != nil {
		return nil, err
	}
	el := c.order.PushFront(&compiledEntry{key: key, compiled: compiled})
	c.entries[key] = el
	for c.order.Len() > c.capacity {
		back := c.order.Back()
		if back == nil {
			break
		}
		c.order.Remove(back)
		delete(c.entries, back.Value.(*compiledEntry).key)
	}
	return compiled, nil
}

// getOrCompile returns the cached compilation for raw, decoding and
// compiling it on a miss. Decode and compile errors are returned unwrapped
// so callers can map them to their existing error messages.
func (c *compiledCache) getOrCompile(raw []byte) (*engine.CompiledRulepack, error) {
	key, compiled, ok := c.lookup(raw)
	if ok {
		return compiled, nil
	}
	var rp engine.Rulepack
	if err := json.Unmarshal(raw, &rp); err != nil {
		return nil, err
	}
	return c.store(key, &rp)
}

func (c *compiledCache) len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.order.Len()
}

func (c *compiledCache) compileCount() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.compiles
}
