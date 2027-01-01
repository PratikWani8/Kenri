package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func genP256Key(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return priv
}

func TestMerkleInclusionAndTampering(t *testing.T) {
	leaves := [][]byte{[]byte("rp-a"), []byte("rp-b"), []byte("rp-c"), []byte("rp-d")}
	root, err := MerkleRoot(leaves)
	if err != nil {
		t.Fatalf("MerkleRoot: %v", err)
	}
	rootHex := hex.EncodeToString(root[:])

	for i := range leaves {
		proof, err := BuildInclusionProof(leaves, uint64(i))
		if err != nil {
			t.Fatalf("BuildInclusionProof(%d): %v", i, err)
		}
		if err := VerifyInclusionProof(leaves[i], proof, rootHex); err != nil {
			t.Fatalf("VerifyInclusionProof(%d) failed: %v", i, err)
		}
	}

	proof, _ := BuildInclusionProof(leaves, 1)
	if err := VerifyInclusionProof([]byte("tampered"), proof, rootHex); err == nil {
		t.Fatal("expected tampered leaf rejection")
	}
	badSibling := proof
	badSibling.Hashes = append([]string{}, proof.Hashes...)
	badSibling.Hashes[0] = "0000000000000000000000000000000000000000000000000000000000000000"
	if err := VerifyInclusionProof(leaves[1], badSibling, rootHex); err == nil {
		t.Fatal("expected tampered sibling rejection")
	}
	truncated := proof
	truncated.Hashes = proof.Hashes[:len(proof.Hashes)-1]
	if err := VerifyInclusionProof(leaves[1], truncated, rootHex); err == nil {
		t.Fatal("expected truncated proof rejection")
	}
	extra := proof
	extra.Hashes = append(append([]string{}, proof.Hashes...), badSibling.Hashes[0])
	if err := VerifyInclusionProof(leaves[1], extra, rootHex); err == nil {
		t.Fatal("expected extra hash rejection")
	}
	if err := VerifyInclusionProof(leaves[1], InclusionProof{LeafIndex: 4, TreeSize: 4}, rootHex); err == nil {
		t.Fatal("expected out-of-range leaf index rejection")
	}
	if err := VerifyInclusionProof(leaves[1], proof, "not-hex"); err == nil {
		t.Fatal("expected malformed root hash rejection")
	}
}

func TestSTHRollbackAndFederatedMirrors(t *testing.T) {
	priv := genP256Key(t)
	trusted := map[string]*ecdsa.PublicKey{"k1": &priv.PublicKey}

	r1, _ := MerkleRoot([][]byte{[]byte("a"), []byte("b")})
	r2, _ := MerkleRoot([][]byte{[]byte("a"), []byte("b"), []byte("c")})
	rAlt, _ := MerkleRoot([][]byte{[]byte("a"), []byte("x")})

	sth2 := SignedTreeHead{LogID: "log1", TreeSize: 2, RootHash: hex.EncodeToString(r1[:]), Timestamp: "2027-01-01T00:00:00Z", KeyID: "k1"}
	sth3 := SignedTreeHead{LogID: "log1", TreeSize: 3, RootHash: hex.EncodeToString(r2[:]), Timestamp: "2027-01-01T01:00:00Z", KeyID: "k1"}
	sth2Alt := SignedTreeHead{LogID: "log1", TreeSize: 2, RootHash: hex.EncodeToString(rAlt[:]), Timestamp: "2027-01-01T00:00:00Z", KeyID: "k1"}
	sthUnknown := SignedTreeHead{LogID: "log1", TreeSize: 2, RootHash: hex.EncodeToString(r1[:]), Timestamp: "2027-01-01T00:00:00Z", KeyID: "unknown"}

	for _, s := range []*SignedTreeHead{&sth2, &sth3, &sth2Alt, &sthUnknown} {
		if err := SignSTH(priv, s); err != nil {
			t.Fatalf("SignSTH: %v", err)
		}
	}

	// Unknown key rejected.
	if err := VerifySTH(sthUnknown, trusted); err == nil {
		t.Fatal("expected unknown key rejection")
	}

	// Tampered signature rejected (flip first byte deterministically).
	badSig := sth2
	sigBytes, _ := hex.DecodeString(badSig.SignatureHex)
	sigBytes[0] ^= 0xff
	badSig.SignatureHex = hex.EncodeToString(sigBytes)
	if err := VerifySTH(badSig, trusted); err == nil {
		t.Fatal("expected invalid signature rejection")
	}

	// Split-view detection across mirrors.
	state := &LogState{Entries: map[string]LogStateEntry{}}
	if err := VerifyFederatedMirrors([]SignedTreeHead{sth2, sth2Alt}, trusted, state); err == nil {
		t.Fatal("expected split-view detection")
	}
	if len(state.Entries) != 0 {
		t.Fatal("state must not mutate on failed mirror verification")
	}

	// Valid federated verification advances state.
	if err := VerifyFederatedMirrors([]SignedTreeHead{sth2, sth3}, trusted, state); err != nil {
		t.Fatalf("VerifyFederatedMirrors valid failed: %v", err)
	}
	// Rollback rejected.
	if err := state.CheckAndAdvance(sth2); err == nil {
		t.Fatal("expected rollback rejection")
	}
	// Same-size conflicting root rejected.
	state2 := &LogState{Entries: map[string]LogStateEntry{"log1": {TreeSize: 2, RootHash: sth2.RootHash}}}
	if err := state2.CheckAndAdvance(sth2Alt); err == nil {
		t.Fatal("expected same-size conflicting root rejection")
	}
	// Repeated identical STH accepted.
	if err := state.CheckAndAdvance(sth3); err != nil {
		t.Fatalf("expected repeated STH acceptance, got %v", err)
	}

	// Atomic persistence and corrupt state recovery rejection.
	statePath := filepath.Join(t.TempDir(), "nested", "log-state.json")
	if err := state.SaveLogState(statePath); err != nil {
		t.Fatalf("SaveLogState: %v", err)
	}
	loaded, err := LoadLogState(statePath)
	if err != nil || loaded.Entries["log1"].TreeSize != 3 {
		t.Fatalf("LoadLogState failed: %v %+v", err, loaded)
	}
	corrupt := filepath.Join(t.TempDir(), "corrupt.json")
	_ = os.WriteFile(corrupt, []byte("{bad"), 0o600)
	if _, err := LoadLogState(corrupt); err == nil {
		t.Fatal("expected error for corrupt state file")
	}
}
