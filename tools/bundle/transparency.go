package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
)

const (
	leafPrefix byte = 0x00
	nodePrefix byte = 0x01
)

// SignedTreeHead represents a signed append-only transparency log head.
type SignedTreeHead struct {
	LogID        string `json:"log_id"`
	TreeSize     uint64 `json:"tree_size"`
	RootHash     string `json:"root_hash"`
	Timestamp    string `json:"timestamp"`
	KeyID        string `json:"key_id"`
	SignatureHex string `json:"signature_hex"`
}

// InclusionProof proves a leaf at LeafIndex belongs to a tree of TreeSize.
type InclusionProof struct {
	LeafIndex uint64   `json:"leaf_index"`
	TreeSize  uint64   `json:"tree_size"`
	Hashes    []string `json:"hashes"`
}

// ConsistencyProof proves FirstRoot (at FirstSize) is a prefix of SecondRoot (at SecondSize).
type ConsistencyProof struct {
	FirstSize  uint64   `json:"first_size"`
	SecondSize uint64   `json:"second_size"`
	FirstRoot  string   `json:"first_root"`
	SecondRoot string   `json:"second_root"`
	Hashes     []string `json:"hashes"`
}

// LogStateEntry tracks the highest verified STH per log_id.
type LogStateEntry struct {
	TreeSize  uint64 `json:"tree_size"`
	RootHash  string `json:"root_hash"`
	Timestamp string `json:"timestamp"`
	KeyID     string `json:"key_id"`
}

// LogState persists rollback protection state keyed by log_id.
type LogState struct {
	Entries map[string]LogStateEntry `json:"entries"`
}

// HashLeaf computes SHA-256(0x00 || data).
func HashLeaf(data []byte) [32]byte {
	h := sha256.New()
	h.Write([]byte{leafPrefix})
	h.Write(data)
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// HashNode computes SHA-256(0x01 || left || right).
func HashNode(left, right [32]byte) [32]byte {
	h := sha256.New()
	h.Write([]byte{nodePrefix})
	h.Write(left[:])
	h.Write(right[:])
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func decodeHashHex(raw string) ([32]byte, error) {
	var out [32]byte
	b, err := hex.DecodeString(strings.TrimSpace(raw))
	if err != nil || len(b) != 32 {
		return out, fmt.Errorf("invalid SHA-256 hex hash %q", raw)
	}
	copy(out[:], b)
	return out, nil
}

// MerkleRoot computes the RFC 6962-style Merkle root for non-empty leaves.
func MerkleRoot(leaves [][]byte) ([32]byte, error) {
	if len(leaves) == 0 {
		return [32]byte{}, errors.New("merkle tree requires at least one leaf")
	}
	level := make([][32]byte, len(leaves))
	for i, leaf := range leaves {
		level[i] = HashLeaf(leaf)
	}
	for len(level) > 1 {
		next := make([][32]byte, 0, (len(level)+1)/2)
		for i := 0; i < len(level); i += 2 {
			if i+1 < len(level) {
				next = append(next, HashNode(level[i], level[i+1]))
			} else {
				next = append(next, level[i])
			}
		}
		level = next
	}
	return level[0], nil
}

// BuildInclusionProof builds an inclusion proof for leafIndex in leaves.
func BuildInclusionProof(leaves [][]byte, leafIndex uint64) (InclusionProof, error) {
	n := uint64(len(leaves))
	if n == 0 || leafIndex >= n {
		return InclusionProof{}, errors.New("leaf index out of range")
	}
	level := make([][32]byte, len(leaves))
	for i, leaf := range leaves {
		level[i] = HashLeaf(leaf)
	}
	idx := int(leafIndex)
	var hashes []string
	for len(level) > 1 {
		if idx%2 == 0 {
			if idx+1 < len(level) {
				hashes = append(hashes, hex.EncodeToString(level[idx+1][:]))
			}
		} else {
			hashes = append(hashes, hex.EncodeToString(level[idx-1][:]))
		}
		next := make([][32]byte, 0, (len(level)+1)/2)
		for i := 0; i < len(level); i += 2 {
			if i+1 < len(level) {
				next = append(next, HashNode(level[i], level[i+1]))
			} else {
				next = append(next, level[i])
			}
		}
		level = next
		idx /= 2
	}
	return InclusionProof{LeafIndex: leafIndex, TreeSize: n, Hashes: hashes}, nil
}

// VerifyInclusionProof verifies leaf membership against expectedRootHex.
func VerifyInclusionProof(leaf []byte, proof InclusionProof, expectedRootHex string) error {
	if proof.TreeSize == 0 || proof.LeafIndex >= proof.TreeSize {
		return errors.New("invalid inclusion proof bounds")
	}
	expectedRoot, err := decodeHashHex(expectedRootHex)
	if err != nil {
		return err
	}
	hash := HashLeaf(leaf)
	idx := proof.LeafIndex
	last := proof.TreeSize - 1
	used := 0

	for last > 0 {
		if idx%2 == 1 {
			if used >= len(proof.Hashes) {
				return errors.New("truncated inclusion proof")
			}
			sibling, err := decodeHashHex(proof.Hashes[used])
			if err != nil {
				return err
			}
			used++
			hash = HashNode(sibling, hash)
		} else if idx < last {
			if used >= len(proof.Hashes) {
				return errors.New("truncated inclusion proof")
			}
			sibling, err := decodeHashHex(proof.Hashes[used])
			if err != nil {
				return err
			}
			used++
			hash = HashNode(hash, sibling)
		}
		idx /= 2
		last /= 2
	}

	if used != len(proof.Hashes) {
		return errors.New("unexpected extra hashes in inclusion proof")
	}
	if hash != expectedRoot {
		return errors.New("merkle inclusion root mismatch")
	}
	return nil
}

// VerifyConsistencyProof checks basic structural consistency between two tree heads.
func VerifyConsistencyProof(proof ConsistencyProof) error {
	if proof.FirstSize == 0 || proof.SecondSize < proof.FirstSize {
		return errors.New("invalid consistency proof tree sizes")
	}
	firstRoot, err := decodeHashHex(proof.FirstRoot)
	if err != nil {
		return err
	}
	secondRoot, err := decodeHashHex(proof.SecondRoot)
	if err != nil {
		return err
	}
	if proof.FirstSize == proof.SecondSize {
		if firstRoot != secondRoot {
			return errors.New("conflicting roots for identical tree size")
		}
		if len(proof.Hashes) != 0 {
			return errors.New("unexpected hashes for equal-size consistency proof")
		}
		return nil
	}
	if len(proof.Hashes) == 0 {
		return errors.New("truncated consistency proof")
	}
	for _, h := range proof.Hashes {
		if _, err := decodeHashHex(h); err != nil {
			return err
		}
	}
	return nil
}

// CanonicalSTHPayload returns the sorted-key JSON payload covered by STH signatures.
// HTML escaping is disabled so Go and JavaScript JSON.stringify produce identical bytes.
func CanonicalSTHPayload(sth SignedTreeHead) []byte {
	payload := struct {
		KeyID     string `json:"key_id"`
		LogID     string `json:"log_id"`
		RootHash  string `json:"root_hash"`
		Timestamp string `json:"timestamp"`
		TreeSize  uint64 `json:"tree_size"`
	}{
		KeyID:     sth.KeyID,
		LogID:     sth.LogID,
		RootHash:  strings.ToLower(strings.TrimSpace(sth.RootHash)),
		Timestamp: sth.Timestamp,
		TreeSize:  sth.TreeSize,
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

// SignSTH signs sth using ECDSA P-256 SHA-256 encoded as 64-byte IEEE P1363 hex.
func SignSTH(priv *ecdsa.PrivateKey, sth *SignedTreeHead) error {
	if priv == nil || priv.Curve != elliptic.P256() {
		return errors.New("signing key must be ECDSA P-256")
	}
	if _, err := decodeHashHex(sth.RootHash); err != nil {
		return err
	}
	digest := sha256.Sum256(CanonicalSTHPayload(*sth))
	r, s, err := ecdsa.Sign(rand.Reader, priv, digest[:])
	if err != nil {
		return err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	sth.SignatureHex = hex.EncodeToString(sig)
	return nil
}

// VerifySTH validates sth structure and signature against trustedKeys.
func VerifySTH(sth SignedTreeHead, trustedKeys map[string]*ecdsa.PublicKey) error {
	if strings.TrimSpace(sth.LogID) == "" || sth.TreeSize == 0 || strings.TrimSpace(sth.KeyID) == "" || strings.TrimSpace(sth.Timestamp) == "" {
		return errors.New("incomplete signed tree head")
	}
	if _, err := decodeHashHex(sth.RootHash); err != nil {
		return err
	}
	pub, ok := trustedKeys[sth.KeyID]
	if !ok || pub == nil || pub.Curve != elliptic.P256() {
		return fmt.Errorf("unknown or untrusted signing key %q", sth.KeyID)
	}
	sig, err := hex.DecodeString(strings.TrimSpace(sth.SignatureHex))
	if err != nil || len(sig) != 64 {
		return errors.New("invalid STH signature encoding")
	}
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	digest := sha256.Sum256(CanonicalSTHPayload(sth))
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return errors.New("invalid STH signature")
	}
	return nil
}

// LoadLogState reads rollback-protection state. A missing file starts empty;
// a corrupt or schema-invalid file returns an error so protection is never silently disabled.
func LoadLogState(path string) (*LogState, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return &LogState{Entries: map[string]LogStateEntry{}}, nil
	}
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("parse log state %s: top-level value must be a JSON object", path)
	}
	var st LogState
	if err := json.Unmarshal(trimmed, &st); err != nil {
		return nil, fmt.Errorf("parse log state %s: %w", path, err)
	}
	if st.Entries == nil {
		return nil, fmt.Errorf("parse log state %s: missing entries map", path)
	}
	for logID, entry := range st.Entries {
		if strings.TrimSpace(logID) == "" {
			return nil, fmt.Errorf("parse log state %s: empty log_id key", path)
		}
		if entry.TreeSize == 0 {
			return nil, fmt.Errorf("parse log state %s: log %q has invalid tree_size 0", path, logID)
		}
		if _, err := decodeHashHex(entry.RootHash); err != nil {
			return nil, fmt.Errorf("parse log state %s: log %q: %w", path, logID, err)
		}
	}
	return &st, nil
}

// SaveLogState writes rollback-protection state atomically.
func (s *LogState) SaveLogState(path string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".log-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

// CheckAndAdvance enforces rollback and same-size root-conflict protection.
func (s *LogState) CheckAndAdvance(sth SignedTreeHead) error {
	if s.Entries == nil {
		s.Entries = map[string]LogStateEntry{}
	}
	normRoot := strings.ToLower(strings.TrimSpace(sth.RootHash))
	if prev, ok := s.Entries[sth.LogID]; ok {
		if sth.TreeSize < prev.TreeSize {
			return fmt.Errorf("rollback detected for log %q: got %d < highest %d", sth.LogID, sth.TreeSize, prev.TreeSize)
		}
		if sth.TreeSize == prev.TreeSize && normRoot != strings.ToLower(prev.RootHash) {
			return fmt.Errorf("conflicting root hash for log %q at tree size %d", sth.LogID, sth.TreeSize)
		}
	}
	s.Entries[sth.LogID] = LogStateEntry{
		TreeSize:  sth.TreeSize,
		RootHash:  normRoot,
		Timestamp: sth.Timestamp,
		KeyID:     sth.KeyID,
	}
	return nil
}

// VerifyFederatedMirrors independently verifies all mirror STHs, detects
// split-view conflicts for matching tree sizes, and advances state only when
// all checks pass.
func VerifyFederatedMirrors(sths []SignedTreeHead, trustedKeys map[string]*ecdsa.PublicKey, state *LogState) error {
	if len(sths) == 0 {
		return errors.New("at least one mirror STH is required")
	}
	observed := map[string]string{}
	for _, sth := range sths {
		if err := VerifySTH(sth, trustedKeys); err != nil {
			return err
		}
		key := fmt.Sprintf("%s#%d", sth.LogID, sth.TreeSize)
		normRoot := strings.ToLower(strings.TrimSpace(sth.RootHash))
		if prev, ok := observed[key]; ok && prev != normRoot {
			return fmt.Errorf("split-view detected for log %q at tree size %d", sth.LogID, sth.TreeSize)
		}
		observed[key] = normRoot
	}
	if state != nil {
		staged := make(map[string]LogStateEntry, len(state.Entries))
		for k, v := range state.Entries {
			staged[k] = v
		}
		// Validate all heads against the previously persisted state first,
		// then stage the highest head per log without treating an older head
		// in the same batch as a rollback.
		for _, sth := range sths {
			normRoot := strings.ToLower(strings.TrimSpace(sth.RootHash))
			if prev, ok := state.Entries[sth.LogID]; ok {
				if sth.TreeSize < prev.TreeSize {
					return fmt.Errorf("rollback detected for log %q: got %d < highest %d", sth.LogID, sth.TreeSize, prev.TreeSize)
				}
				if sth.TreeSize == prev.TreeSize && normRoot != strings.ToLower(prev.RootHash) {
					return fmt.Errorf("conflicting root hash for log %q at tree size %d", sth.LogID, sth.TreeSize)
				}
			}
			cur, exists := staged[sth.LogID]
			if !exists || sth.TreeSize > cur.TreeSize {
				staged[sth.LogID] = LogStateEntry{
					TreeSize:  sth.TreeSize,
					RootHash:  normRoot,
					Timestamp: sth.Timestamp,
					KeyID:     sth.KeyID,
				}
			}
		}
		state.Entries = staged
	}
	return nil
}
