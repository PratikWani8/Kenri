package monitor

import (
	"context"
	"fmt"
	"io"
	"net/http"
)

// PermanentRedirect describes one accepted 301 or 308 hop.
type PermanentRedirect struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Status int    `json:"status"`
}

// RedirectInfo reports permanent hops and the last destination reachable
// from the original URL without following a temporary redirect.
type RedirectInfo struct {
	PermanentRedirects    []PermanentRedirect `json:"permanent_redirects,omitempty"`
	SuggestedCanonicalURL string              `json:"suggested_canonical_url,omitempty"`
}

// Collect metadata per call, never on the shared client. Digest-only fetchers
// can keep implementing FetchDigest without knowing about redirect reporting.
type redirectKey struct{}

func fetchSource(ctx context.Context, f DigestFetcher, raw string, info *RedirectInfo) (string, error) {
	return f.FetchDigest(context.WithValue(ctx, redirectKey{}, info), raw)
}

func (info *RedirectInfo) record(req *http.Request, via []*http.Request) {
	if req.Response == nil || len(via) == 0 {
		return
	}
	status := req.Response.StatusCode
	if status != http.StatusMovedPermanently && status != http.StatusPermanentRedirect {
		return
	}
	dest := req.URL.String()
	info.PermanentRedirects = append(info.PermanentRedirects, PermanentRedirect{From: via[len(via)-1].URL.String(), To: dest, Status: status})
	// A temporary redirect breaks the permanent chain from the original URL.
	if len(info.PermanentRedirects) == len(via) && req.URL.Scheme == "https" {
		info.SuggestedCanonicalURL = dest
	}
}

// WriteRedirects explains why a source may need review even when its digest is unchanged.
func (info RedirectInfo) WriteRedirects(w io.Writer, label string) error {
	for _, hop := range info.PermanentRedirects {
		if _, err := fmt.Fprintf(w, "REDIRECT [%s]: %d %s -> %s\n", label, hop.Status, hop.From, hop.To); err != nil {
			return err
		}
	}
	if info.SuggestedCanonicalURL != "" {
		if _, err := fmt.Fprintf(w, "SUGGESTED CANONICAL [%s]: %s\n", label, info.SuggestedCanonicalURL); err != nil {
			return err
		}
	}
	return nil
}
