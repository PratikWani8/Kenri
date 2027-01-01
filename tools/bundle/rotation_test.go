package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writePublicKey(t *testing.T, dir, name string, pub *ecdsa.PublicKey) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// signedTestBundle signs the sample rulepack in a temp dir with a persistent
// key and returns the manifest path and the signing key.
func signedTestBundle(t *testing.T, kid, expires string) (string, *ecdsa.PrivateKey) {
	t.Helper()
	dir := t.TempDir()
	chdir(t, dir)
	writeSampleRulepack(t, dir, "pack.yaml", "in.example", "0.1.0")
	keyPath, key := writePKCS8Key(t, dir)
	args := []string{"-key", keyPath, "-kid", kid}
	if expires != "" {
		args = append(args, "-expires", expires)
	}
	args = append(args, ".")
	var stdout, stderr bytes.Buffer
	if code := run(args, &stdout, &stderr, func(string) string { return "" }); code != 0 {
		t.Fatalf("sign failed: %s", stderr.String())
	}
	manifestPath := filepath.Join(dir, "bundle.json")
	if err := os.WriteFile(manifestPath, stdout.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return manifestPath, key
}

func TestNormalizeExpiryAcceptsInstantAndDuration(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	got, err := normalizeExpiry("2027-03-01T00:00:00+05:30", now)
	if err != nil || got != "2027-02-28T18:30:00Z" {
		t.Fatalf("instant = %q, %v", got, err)
	}
	got, err = normalizeExpiry("720h", now)
	if err != nil || got != "2027-01-31T12:00:00Z" {
		t.Fatalf("duration = %q, %v", got, err)
	}
	for _, bad := range []string{"2026-12-31T00:00:00Z", "0s", "-1h", "next week", "2027-02-01"} {
		if _, err := normalizeExpiry(bad, now); err == nil {
			t.Fatalf("expected %q to be refused", bad)
		}
	}
}

func TestExpiryRejectsOutOfRangeOffsetsAndClockValues(t *testing.T) {
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	bad := []string{
		"2027-02-28T00:00:00+24:00",
		"2027-02-28T00:00:00+00:60",
		"2027-02-28T00:00:00-99:00",
		"2027-02-30T00:00:00Z",
		"2027-02-28T24:00:00Z",
		"2027-02-28T23:60:00Z",
		"2027-02-28T23:59:60Z",
		"2027-13-01T00:00:00Z",
		// Shapes time.Parse tolerates but RFC 3339 does not.
		"2027-02-28T1:00:00Z",
		"2027-02-28T00:00:00,123Z",
		"2027-02-28T00:00:00.Z",
		"2027-02-28T00:00:00+0530",
		"2027-2-28T00:00:00Z",
		" 2027-02-28T00:00:00Z",
	}
	for _, value := range bad {
		if _, err := normalizeExpiry(value, now); err == nil {
			t.Errorf("normalizeExpiry accepted %q", value)
		}
		if err := checkExpiry(value, now); err == nil || !strings.Contains(err.Error(), "RFC 3339") {
			t.Errorf("checkExpiry(%q) = %v", value, err)
		}
	}
	for value, want := range map[string]string{
		"2027-02-28T23:59:59+23:59":      "2027-02-28T00:00:59Z",
		"2027-02-28T00:00:00-05:30":      "2027-02-28T05:30:00Z",
		"2028-02-29T12:00:00.123456789Z": "2028-02-29T12:00:00Z",
	} {
		got, err := normalizeExpiry(value, now)
		if err != nil || got != want {
			t.Errorf("normalizeExpiry(%q) = %q, %v; want %q", value, got, err, want)
		}
		if err := checkExpiry(value, now); err != nil {
			t.Errorf("checkExpiry(%q) = %v", value, err)
		}
	}
	if got, err := normalizeExpiry("48h", now); err != nil || got != "2027-01-03T00:00:00Z" {
		t.Errorf("duration expiry = %q, %v", got, err)
	}
}

func TestSignedBundleRecordsAndBindsExpiry(t *testing.T) {
	manifestPath, key := signedTestBundle(t, "publisher-2027", "2160h")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	m := decodeManifest(t, raw)
	if _, err := time.Parse(time.RFC3339, m.ExpiresAt); err != nil || !strings.HasSuffix(m.ExpiresAt, "Z") {
		t.Fatalf("expires_at = %q", m.ExpiresAt)
	}
	payload, err := canonicalSignedPayload(&m)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"entries":{`) || !strings.Contains(string(payload), `},"expires_at":"`+m.ExpiresAt+`","kid":`) {
		t.Fatalf("expires_at not in canonical position: %s", payload)
	}
	pub := writePublicKey(t, filepath.Dir(manifestPath), "pub.pem", &key.PublicKey)
	if err := verifyBundle(manifestPath, pub); err != nil {
		t.Fatalf("fresh bundle rejected: %v", err)
	}

	// Extending the expiry without re-signing must break the signature.
	m.ExpiresAt = "2099-01-01T00:00:00Z"
	tampered, _ := json.Marshal(m)
	if err := os.WriteFile(manifestPath, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyBundle(manifestPath, pub); err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("extended expiry accepted: %v", err)
	}
}

func TestVerifyRejectsExpiredAndMalformedExpiry(t *testing.T) {
	manifestPath, key := signedTestBundle(t, "publisher-2027", "1h")
	pins := []pinnedKey{{Pub: &key.PublicKey}}
	if err := verifyBundleWithPins(manifestPath, pins, time.Now()); err != nil {
		t.Fatalf("unexpired bundle rejected: %v", err)
	}
	if err := verifyBundleWithPins(manifestPath, pins, time.Now().Add(2*time.Hour)); err == nil || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("expired bundle accepted: %v", err)
	}

	if err := checkExpiry("2027-02-01", time.Now()); err == nil || !strings.Contains(err.Error(), "RFC 3339") {
		t.Fatalf("malformed expiry accepted: %v", err)
	}
	if err := checkExpiry("", time.Now()); err != nil {
		t.Fatalf("bundle without expiry rejected: %v", err)
	}
}

func TestBundleWithoutExpiryKeepsLegacyPayload(t *testing.T) {
	_, _, m, _ := writeBundle(t)
	payload, err := canonicalSignedPayload(&m)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(payload), "expires_at") {
		t.Fatalf("empty expires_at leaked into signed payload: %s", payload)
	}
}

func TestVerifyBundleKeyRotation(t *testing.T) {
	oldManifest, oldKey := signedTestBundle(t, "publisher-2026", "")
	newManifest, newKey := signedTestBundle(t, "publisher-2027", "")
	dir := t.TempDir()
	oldPub := writePublicKey(t, dir, "old.pem", &oldKey.PublicKey)
	newPub := writePublicKey(t, dir, "new.pem", &newKey.PublicKey)

	// Transition window: both keys pinned by kid, both bundles verify.
	both, err := loadPinnedKeys([]string{"publisher-2026=" + oldPub, "publisher-2027=" + newPub})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{oldManifest, newManifest} {
		if err := verifyBundleWithPins(path, both, time.Now()); err != nil {
			t.Fatalf("%s rejected during rotation window: %v", path, err)
		}
	}

	// After retiring the old key, its bundles are rejected as unpinned.
	newOnly, err := loadPinnedKeys([]string{"publisher-2027=" + newPub})
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyBundleWithPins(newManifest, newOnly, time.Now()); err != nil {
		t.Fatalf("current bundle rejected: %v", err)
	}
	if err := verifyBundleWithPins(oldManifest, newOnly, time.Now()); err == nil || !strings.Contains(err.Error(), "not a pinned publisher key") {
		t.Fatalf("retired-key bundle accepted: %v", err)
	}

	// A kid pinned to the wrong key fails the signature check.
	swapped, err := loadPinnedKeys([]string{"publisher-2027=" + oldPub})
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyBundleWithPins(newManifest, swapped, time.Now()); err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("bundle accepted under the wrong pinned key: %v", err)
	}
}

func TestVerifyBundleRejectsUntrustedKeyEvenIfEmbedded(t *testing.T) {
	manifestPath, _ := signedTestBundle(t, "publisher-2027", "")
	stranger, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub := writePublicKey(t, t.TempDir(), "stranger.pem", &stranger.PublicKey)
	if err := verifyBundle(manifestPath, pub); err == nil {
		t.Fatal("bundle verified against a key that did not sign it")
	}
}

func TestRunVerifyAcceptsMultiplePinnedKeys(t *testing.T) {
	manifestPath, key := signedTestBundle(t, "publisher-2027", "")
	stranger, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	strangerPub := writePublicKey(t, dir, "stranger.pem", &stranger.PublicKey)
	pub := writePublicKey(t, dir, "pub.pem", &key.PublicKey)
	var stdout, stderr bytes.Buffer
	code := run([]string{"verify", manifestPath, "publisher-2026=" + strangerPub, "publisher-2027=" + pub}, &stdout, &stderr, func(string) string { return "" })
	if code != 0 || !strings.Contains(stdout.String(), "OK") {
		t.Fatalf("verify with rotated keys failed: %s", stderr.String())
	}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"verify", manifestPath, "publisher-2026=" + pub}, &stdout, &stderr, func(string) string { return "" })
	if code == 0 || !strings.Contains(stderr.String(), "not a pinned publisher key") {
		t.Fatalf("unpinned kid accepted: %s", stdout.String())
	}
}

func TestSignAndVerifyReleaseArtifact(t *testing.T) {
	dir := t.TempDir()
	keyPath, key := writePKCS8Key(t, dir)
	wasm := filepath.Join(dir, "kenri.wasm")
	sums := filepath.Join(dir, "SHA256SUMS.txt")
	if err := os.WriteFile(wasm, []byte("\x00asm synthetic"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sums, []byte("abc  kenri.wasm\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{envBundleKey: keyPath, envBundleKID: "release-2027"}
	var stdout, stderr bytes.Buffer
	if code := run([]string{"sign-file", wasm, sums}, &stdout, &stderr, func(k string) string { return env[k] }); code != 0 {
		t.Fatalf("sign-file failed: %s", stderr.String())
	}
	if !strings.Contains(stdout.String(), "kid=release-2027") {
		t.Fatalf("sign-file did not report the kid: %s", stdout.String())
	}
	pub := writePublicKey(t, dir, "pub.pem", &key.PublicKey)
	pins, err := loadPinnedKeys([]string{"release-2027=" + pub})
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{wasm, sums} {
		if err := verifyFileSignature(f, f+".sig", pins); err != nil {
			t.Fatalf("%s: %v", f, err)
		}
	}

	// A signature cannot be moved to another artifact.
	if err := verifyFileSignature(sums, wasm+".sig", pins); err == nil || !strings.Contains(err.Error(), "signature is for") {
		t.Fatalf("signature reused for another file: %v", err)
	}
	// An unpinned kid is rejected.
	otherKid, _ := loadPinnedKeys([]string{"release-2026=" + pub})
	if err := verifyFileSignature(wasm, wasm+".sig", otherKid); err == nil || !strings.Contains(err.Error(), "not a pinned") {
		t.Fatalf("unpinned kid accepted: %v", err)
	}
	// Changing the recorded kid without re-signing breaks the signature.
	var sig artifactSignature
	raw, _ := os.ReadFile(wasm + ".sig")
	if err := json.Unmarshal(raw, &sig); err != nil {
		t.Fatal(err)
	}
	sig.KID = "release-2026"
	forged, _ := json.Marshal(sig)
	if err := os.WriteFile(wasm+".sig", forged, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyFileSignature(wasm, wasm+".sig", otherKid); err == nil || !strings.Contains(err.Error(), "signature verification failed") {
		t.Fatalf("relabelled kid accepted: %v", err)
	}
	// Tampered artifact bytes are rejected.
	if err := os.WriteFile(sums, []byte("tampered\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := verifyFileSignature(sums, sums+".sig", pins); err == nil || !strings.Contains(err.Error(), "digest mismatch") {
		t.Fatalf("tampered artifact accepted: %v", err)
	}
}

func TestSignFileRequiresKeyAndKID(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"sign-file", "x"}, &stdout, &stderr, func(string) string { return "" }); code == 0 || !strings.Contains(stderr.String(), "signing key required") {
		t.Fatalf("sign-file without key: %s", stderr.String())
	}
	stderr.Reset()
	if code := run([]string{"sign-file", "-key", "k.pem", "x"}, &stdout, &stderr, func(string) string { return "" }); code == 0 || !strings.Contains(stderr.String(), "kid required") {
		t.Fatalf("sign-file without kid: %s", stderr.String())
	}
}
