package monitor

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestPermanentRedirects(t *testing.T) {
	const root = "https://example.gov.in"
	for _, tc := range []struct {
		name          string
		first, second int
		want          []PermanentRedirect
		canonical     string
	}{
		{"permanent chain", 301, 308, []PermanentRedirect{{root + "/old", root + "/middle", 301}, {root + "/middle", root + "/new", 308}}, root + "/new"},
		{"temporary", 302, 302, nil, ""},
		{"temporary suffix", 308, 302, []PermanentRedirect{{root + "/old", root + "/middle", 308}}, root + "/middle"},
		{"temporary prefix", 302, 301, []PermanentRedirect{{root + "/middle", root + "/new", 301}}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := NewFetcher([]string{"example.gov.in"})
			f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/robots.txt":
					w.WriteHeader(404)
				case "/old":
					http.Redirect(w, r, "/middle", tc.first)
				case "/middle":
					http.Redirect(w, r, "/new", tc.second)
				case "/new":
					w.Header().Set("Content-Type", "text/plain")
					w.Write([]byte("same"))
				default:
					t.Errorf("unexpected request: %s", r.URL)
				}
			}))
			obs := CheckURLs(context.Background(), f, []string{root + "/old", root + "/new"}, 2, 0)
			if len(obs) != 2 {
				t.Fatalf("got %d observations, want 2", len(obs))
			}
			for _, o := range obs {
				if o.Status != "ok" {
					t.Fatalf("fetch failed: %+v", o)
				}
				if o.URL == root+"/new" {
					if len(o.PermanentRedirects) != 0 || o.SuggestedCanonicalURL != "" {
						t.Fatalf("redirects leaked: %+v", o)
					}
					continue
				}
				if !reflect.DeepEqual(o.PermanentRedirects, tc.want) || o.SuggestedCanonicalURL != tc.canonical {
					t.Fatalf("unexpected observation: %+v", o)
				}
			}
			program := LiveProgram{ID: "test", Source: root + "/old", SnapshotHash: rawSHA256Hex("same")}
			report := CheckLivePrograms(context.Background(), []LiveProgram{program}, time.Now(), f)
			finding := report.Findings[0]
			if len(finding.SourceAlerts) != 1 {
				t.Fatalf("unexpected finding: %+v", finding)
			}
			a := finding.SourceAlerts[0]
			if a.Status != SourceUnchanged || a.NeedsReview() != (len(tc.want) > 0) || !reflect.DeepEqual(a.PermanentRedirects, tc.want) || a.SuggestedCanonicalURL != tc.canonical {
				t.Fatalf("unexpected source alert: %+v", a)
			}
			data, err := json.Marshal(a)
			if err != nil || strings.Contains(string(data), "suggested_canonical_url") != (tc.canonical != "") {
				t.Fatalf("unexpected JSON: %s (%v)", data, err)
			}
		})
	}
}

func TestRejectedRedirectHasNoSuggestion(t *testing.T) {
	f := NewFetcher([]string{"example.gov.in"})
	f.Client.Transport = handlerTransport(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Host != "example.gov.in" {
			t.Errorf("followed a rejected redirect to %s", r.URL)
		}
		switch r.URL.Path {
		case "/robots.txt":
			w.WriteHeader(404)
		case "/old":
			http.Redirect(w, r, "/middle", 301)
		default:
			http.Redirect(w, r, "https://other.test/new", 308)
		}
	}))
	obs := CheckURLs(context.Background(), f, []string{"https://example.gov.in/old"}, 1, 0)[0]
	if !strings.Contains(obs.Status, "not in allowlist") || obs.SuggestedCanonicalURL != "" || len(obs.PermanentRedirects) > 0 {
		t.Fatalf("unexpected rejected chain: %+v", obs)
	}
}
