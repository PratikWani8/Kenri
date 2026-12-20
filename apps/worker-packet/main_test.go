package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func trySymlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks unavailable in this environment: %v", err)
	}
}

func TestResolveTemplatePathJail(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	validFile := filepath.Join(root, "in.example.merit-scholarship.json")
	nestedFile := filepath.Join(root, "nested", "form.json")
	secretFile := filepath.Join(outside, "secret.json")

	writeFile(t, validFile, `{}`)
	writeFile(t, nestedFile, `{}`)
	writeFile(t, secretFile, `{"secret":true}`)

	// Normal and nested template resolution.
	got, err := ResolveTemplatePath(root, "in.example.merit-scholarship.json")
	if err != nil {
		t.Fatalf("expected valid template path, got %v", err)
	}
	wantRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatalf("eval root: %v", err)
	}
	if got != filepath.Join(wantRoot, "in.example.merit-scholarship.json") {
		t.Fatalf("unexpected resolved path: %s", got)
	}

	if _, err := ResolveTemplatePath(root, filepath.Join("nested", "form.json")); err != nil {
		t.Fatalf("expected valid nested template path, got %v", err)
	}

	// Traversal, absolute, empty, malformed, and missing paths.
	cases := []string{
		"",
		"   ",
		".",
		"..",
		"../secret.json",
		"nested/../../secret.json",
		secretFile,
		"bad\x00name.json",
		"does-not-exist.json",
	}
	for _, rel := range cases {
		if _, err := ResolveTemplatePath(root, rel); err == nil {
			t.Errorf("expected error for template path %q, got nil", rel)
		}
	}
}

func TestResolveTemplatePathSymlinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()

	insideFile := filepath.Join(root, "real.json")
	outsideFile := filepath.Join(outside, "secret.json")
	writeFile(t, insideFile, `{}`)
	writeFile(t, outsideFile, `{"secret":true}`)

	t.Run("rejects symlink to outside file", func(t *testing.T) {
		link := filepath.Join(root, "escape.json")
		trySymlink(t, outsideFile, link)
		if _, err := ResolveTemplatePath(root, "escape.json"); err == nil {
			t.Fatal("expected symlink escape to outside file to be rejected")
		}
	})

	t.Run("rejects symlink to outside directory", func(t *testing.T) {
		linkDir := filepath.Join(root, "extdir")
		trySymlink(t, outside, linkDir)
		if _, err := ResolveTemplatePath(root, filepath.Join("extdir", "secret.json")); err == nil {
			t.Fatal("expected symlink escape via outside directory to be rejected")
		}
	})

	t.Run("allows symlink resolving inside root", func(t *testing.T) {
		link := filepath.Join(root, "alias.json")
		trySymlink(t, insideFile, link)
		if _, err := ResolveTemplatePath(root, "alias.json"); err != nil {
			t.Fatalf("expected valid internal symlink to succeed, got %v", err)
		}
	})
}

func TestHealthzEndpoint(t *testing.T) {
	mux := NewMux(t.TempDir())

	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if body["status"] != "ok" {
		t.Fatalf("unexpected healthz body: %v", body)
	}

	postReq := httptest.NewRequest(http.MethodPost, "/healthz", nil)
	postRec := httptest.NewRecorder()
	mux.ServeHTTP(postRec, postReq)
	if postRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for POST /healthz, got %d", postRec.Code)
	}
}

func TestRenderEndpoint(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{
		"scheme_id": "in.example.merit-scholarship",
		"version": "0.2.0",
		"fields": {
			"applicant_dob": { "from": "dob", "required": true },
			"family_income": { "from": "income", "required": true },
			"optional_note": { "from": "note", "required": false }
		}
	}`)
	mux := NewMux(root)

	t.Run("renders valid packet", func(t *testing.T) {
		payload := `{"template":"sample.json","data":{"dob":"2005-01-15","income":100000}}`
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var resp RenderResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if resp.SchemeID != "in.example.merit-scholarship" || resp.Fields["applicant_dob"] != "2005-01-15" {
			t.Fatalf("unexpected render response: %+v", resp)
		}
	})

	t.Run("rejects wrong method", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/render", nil)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})

	t.Run("rejects unsupported content type", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "text/plain")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415, got %d", rec.Code)
		}
	})

	t.Run("rejects malformed JSON and unknown fields", func(t *testing.T) {
		for _, body := range []string{`{`, ``, `{"template":"sample.json","data":{},"extra":1}`} {
			req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Errorf("expected 400 for body %q, got %d", body, rec.Code)
			}
		}
	})

	t.Run("rejects oversized request body", func(t *testing.T) {
		oversized := `{"template":"sample.json","data":{"blob":"` + strings.Repeat("a", maxRequestBodyBytes+100) + `"}}`
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(oversized))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", rec.Code)
		}
	})

	t.Run("rejects missing required field", func(t *testing.T) {
		payload := `{"template":"sample.json","data":{"dob":"2005-01-15"}}`
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnprocessableEntity {
			t.Fatalf("expected 422, got %d", rec.Code)
		}
	})

	t.Run("returns 404 for missing template without leaking paths", func(t *testing.T) {
		payload := `{"template":"missing.json","data":{}}`
		req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d", rec.Code)
		}
		if strings.Contains(rec.Body.String(), root) {
			t.Fatalf("error response leaked template root path: %s", rec.Body.String())
		}
	})

	t.Run("handles concurrent requests safely", func(t *testing.T) {
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				payload := `{"template":"sample.json","data":{"dob":"2005-01-15","income":50000}}`
				req := httptest.NewRequest(http.MethodPost, "/v1/render", strings.NewReader(payload))
				req.Header.Set("Content-Type", "application/json")
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					t.Errorf("concurrent request expected 200, got %d", rec.Code)
				}
			}()
		}
		wg.Wait()
	})
}

func TestRunCLI(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "sample.json"), `{
		"scheme_id": "in.example.merit-scholarship",
		"version": "0.2.0",
		"fields": {
			"applicant_dob": { "from": "dob", "required": true }
		}
	}`)

	var out bytes.Buffer
	err := runCLI(root, strings.NewReader(`{"template":"sample.json","data":{"dob":"2006-05-01"}}`), &out)
	if err != nil {
		t.Fatalf("runCLI failed: %v", err)
	}
	if !strings.Contains(out.String(), `"applicant_dob": "2006-05-01"`) {
		t.Fatalf("unexpected CLI output: %s", out.String())
	}
}

func FuzzResolveTemplatePath(f *testing.F) {
	root := f.TempDir()
	if err := os.WriteFile(filepath.Join(root, "valid.json"), []byte(`{}`), 0o600); err != nil {
		f.Fatalf("seed file: %v", err)
	}
	for _, seed := range []string{
		"",
		"valid.json",
		"../secret.json",
		"a/../../b",
		"/etc/passwd",
		"a\\..\\b",
		"bad\x00path",
		"..",
		".",
	} {
		f.Add(seed)
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		f.Fatalf("eval root: %v", err)
	}
	f.Fuzz(func(t *testing.T, rel string) {
		got, err := ResolveTemplatePath(root, rel)
		if err == nil && !isWithinRoot(rootReal, got) {
			t.Fatalf("ResolveTemplatePath escaped root for %q: %s", rel, got)
		}
	})
}
