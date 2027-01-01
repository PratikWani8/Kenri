package main

import (
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// artifactSignature is the detached signature written next to a release
// artifact as <file>.sig. The ECDSA P-256 signature covers the SHA-256 of
// the canonical JSON of {file, kid, sha256}, so the file name and the
// publisher kid cannot be swapped without invalidating it.
type artifactSignature struct {
	File      string `json:"file"`
	KID       string `json:"kid"`
	SHA256    string `json:"sha256"`
	Signature string `json:"signature_hex"`
}

// signedArtifactContent is the canonical payload for artifactSignature.
// Field order is part of the encoding: file, kid, sha256.
type signedArtifactContent struct {
	File   string `json:"file"`
	KID    string `json:"kid"`
	SHA256 string `json:"sha256"`
}

func artifactPayload(file, kid, sum string) ([]byte, error) {
	return json.Marshal(signedArtifactContent{File: file, KID: kid, SHA256: sum})
}

// runSignFiles implements `bundle sign-file -key K -kid ID <file>...`. The
// key and kid fall back to KENRI_BUNDLE_KEY and KENRI_BUNDLE_KID. There is
// no ephemeral mode: a release signature from a throwaway key is useless.
func runSignFiles(args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("sign-file", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	keyFlag := fs.String("key", "", "path to (or PEM of) an ECDSA P-256 signing private key")
	kidFlag := fs.String("kid", "", "publisher key identifier recorded in each signature")
	if err := fs.Parse(args); err != nil {
		fmt.Fprintf(stderr, "sign-file: %v\n", err)
		return 1
	}
	keySource := strings.TrimSpace(*keyFlag)
	if keySource == "" {
		keySource = strings.TrimSpace(getenv(envBundleKey))
	}
	kid := strings.TrimSpace(*kidFlag)
	if kid == "" {
		kid = strings.TrimSpace(getenv(envBundleKID))
	}
	if keySource == "" {
		fmt.Fprintf(stderr, "sign-file: signing key required: pass -key or set %s\n", envBundleKey)
		return 1
	}
	if kid == "" {
		fmt.Fprintf(stderr, "sign-file: kid required: pass -kid or set %s\n", envBundleKID)
		return 1
	}
	if fs.NArg() == 0 {
		fmt.Fprintln(stderr, "usage: bundle sign-file -key <key.pem> -kid <kid> <file>...")
		return 1
	}
	key, err := loadSigningKey(keySource)
	if err != nil {
		fmt.Fprintf(stderr, "sign-file: %v\n", err)
		return 1
	}
	for _, path := range fs.Args() {
		sig, err := signFile(path, kid, key)
		if err != nil {
			fmt.Fprintf(stderr, "sign-file: %v\n", err)
			return 1
		}
		out, err := json.MarshalIndent(sig, "", "  ")
		if err != nil {
			fmt.Fprintf(stderr, "sign-file: %v\n", err)
			return 1
		}
		sigPath := path + ".sig"
		if err := os.WriteFile(sigPath, append(out, '\n'), 0o644); err != nil {
			fmt.Fprintf(stderr, "sign-file: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "signed %s kid=%s sha256=%s\n", sig.File, sig.KID, sig.SHA256)
	}
	return 0
}

func signFile(path, kid string, key *ecdsa.PrivateKey) (artifactSignature, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return artifactSignature{}, err
	}
	sum := sha256.Sum256(raw)
	sig := artifactSignature{File: filepath.Base(path), KID: kid, SHA256: hex.EncodeToString(sum[:])}
	payload, err := artifactPayload(sig.File, sig.KID, sig.SHA256)
	if err != nil {
		return artifactSignature{}, err
	}
	digest := sha256.Sum256(payload)
	der, err := ecdsa.SignASN1(rand.Reader, key, digest[:])
	if err != nil {
		return artifactSignature{}, fmt.Errorf("sign %s: %w", path, err)
	}
	sig.Signature = hex.EncodeToString(der)
	return sig, nil
}

// verifyFileSignature checks a detached artifact signature against pinned
// publisher keys, the artifact's current bytes, and its file name.
func verifyFileSignature(path, sigPath string, pins []pinnedKey) error {
	rawSig, err := os.ReadFile(sigPath)
	if err != nil {
		return err
	}
	var sig artifactSignature
	if err := json.Unmarshal(rawSig, &sig); err != nil {
		return fmt.Errorf("parse %s: %w", sigPath, err)
	}
	if sig.File != filepath.Base(path) {
		return fmt.Errorf("signature is for %q, not %q", sig.File, filepath.Base(path))
	}
	candidates := pinsForKID(pins, sig.KID)
	if len(candidates) == 0 {
		return fmt.Errorf("signature kid %q is not a pinned publisher key", sig.KID)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(raw)
	if actual := hex.EncodeToString(sum[:]); actual != strings.ToLower(sig.SHA256) {
		return fmt.Errorf("%s: digest mismatch (signature %s, file %s)", sig.File, sig.SHA256, actual)
	}
	payload, err := artifactPayload(sig.File, sig.KID, strings.ToLower(sig.SHA256))
	if err != nil {
		return err
	}
	digest := sha256.Sum256(payload)
	der, err := hex.DecodeString(sig.Signature)
	if err != nil {
		return fmt.Errorf("signature_hex: %w", err)
	}
	for _, pin := range candidates {
		if ecdsa.VerifyASN1(pin.Pub, digest[:], der) {
			return nil
		}
	}
	return fmt.Errorf("ECDSA P-256 signature verification failed for %s", sig.File)
}
