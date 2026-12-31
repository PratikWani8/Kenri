package monitor

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"
)

type SourceStatus string

const (
	SourceUnchanged SourceStatus = "unchanged"
	SourceChanged   SourceStatus = "changed"
	SourceUntracked SourceStatus = "untracked"
	SourceFailed    SourceStatus = "fetch_failed"
)

// DigestFetcher allows the source checker to use the secure
// Fetcher in production and a mock fetcher in unit tests.
type DigestFetcher interface {
	FetchDigest(ctx context.Context, rawURL string) (string, error)
}

type SourceAlert struct {
	RedirectInfo
	URL            string       `json:"url"`
	PreviousDigest string       `json:"previous_digest"`
	CurrentDigest  string       `json:"current_digest"`
	Status         SourceStatus `json:"status"`
}

func validDigest(digest string) bool {
	decoded, err := hex.DecodeString(digest)
	return err == nil && len(decoded) == sha256.Size
}

// CheckSourceDiff compares the current source fingerprint
// against a previously recorded fingerprint.
func CheckSourceDiff(
	ctx context.Context,
	fetcher DigestFetcher,
	sourceURL string,
	previousDigest string,
) (SourceAlert, error) {

	alert := SourceAlert{
		URL:            sourceURL,
		PreviousDigest: previousDigest,
		Status:         SourceFailed,
	}

	if strings.TrimSpace(sourceURL) == "" {
		return alert, fmt.Errorf("source URL is required")
	}

	if previousDigest != "" && !validDigest(previousDigest) {
		return alert, fmt.Errorf("invalid previous source digest")
	}

	var redirects RedirectInfo
	currentDigest, err := fetchSource(ctx, fetcher, sourceURL, &redirects)

	if err != nil {
		return alert, fmt.Errorf(
			"fetch source %s: %w",
			sourceURL,
			err,
		)
	}

	if !validDigest(currentDigest) {
		return alert, fmt.Errorf("invalid current source digest")
	}

	alert.RedirectInfo = redirects
	alert.CurrentDigest = currentDigest

	switch {
	case previousDigest == "":
		alert.Status = SourceUntracked

	case strings.EqualFold(previousDigest, currentDigest):
		alert.Status = SourceUnchanged

	default:
		alert.Status = SourceChanged
	}

	return alert, nil
}

// NeedsReview reports whether a source requires attention.
func (a SourceAlert) NeedsReview() bool {
	return len(a.PermanentRedirects) > 0 || a.Status == SourceChanged ||
		a.Status == SourceUntracked ||
		a.Status == SourceFailed
}
