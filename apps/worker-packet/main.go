package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"mime"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	defaultTemplateRoot      = "packages/form-templates"
	defaultListenAddr        = ":8082"
	defaultShutdownWait      = 10 * time.Second
	maxRequestBodyBytes      = 1 << 20 // 1 MiB
	maxTemplateBytes         = 2 << 20 // 2 MiB
	authEnvVar               = "WORKER_PACKET_AUTH_TOKEN"
	minAuthTokenBytes        = 32
	minMetricsAuthTokenBytes = 32
	metricsAuthEnvVar        = "METRICS_AUTH_TOKEN"
	metricsAddrEnvVar        = "METRICS_ADDR"
	metricsDisabledEnvVar    = "METRICS_DISABLED"
)

var (
	errInvalidTemplatePath = errors.New("invalid template path")
	errTemplateEscape      = errors.New("template path escapes jail")
	errTemplateNotFound    = errors.New("template not found")
	errMissingRequired     = errors.New("missing required template field")
	errVersionMismatch     = errors.New("template version does not match the requested version")
	errIndexNotReady       = errors.New("template index is not ready")
)

// TemplateField describes a single mapped field in a form template JSON file.
type TemplateField struct {
	From     string `json:"from"`
	Required bool   `json:"required"`
}

// FormTemplate matches the JSON schema under packages/form-templates/.
type FormTemplate struct {
	SchemeID string                   `json:"scheme_id"`
	Version  string                   `json:"version"`
	Fields   map[string]TemplateField `json:"fields"`
}

// RenderRequest is the JSON request body accepted by POST /v1/render and CLI mode.
type RenderRequest struct {
	Template string         `json:"template"`
	Data     map[string]any `json:"data"`
	// Version is the scheme version the caller validated. When it is set, the
	// template on disk has to be that same version, or the packet would be
	// rendered from another version of the scheme.
	Version string `json:"version,omitempty"`
}

// RenderResponse is the JSON packet returned after rendering a validated template.
type RenderResponse struct {
	SchemeID string         `json:"scheme_id"`
	Version  string         `json:"version"`
	Template string         `json:"template"`
	Fields   map[string]any `json:"fields"`
}

var statusClasses = [...]string{"2xx", "3xx", "4xx", "5xx", "other"}

// WorkerMetrics tracks payload-free Prometheus counters for worker-packet.
type WorkerMetrics struct {
	byStatus       [len(statusClasses)]atomic.Int64
	RenderRequests atomic.Int64
	RenderErrors   atomic.Int64
	AuthFailures   atomic.Int64
	Panics         atomic.Int64
}

func (m *WorkerMetrics) recordStatus(status int) {
	index := len(statusClasses) - 1
	if status >= 200 && status < 600 {
		index = status/100 - 2
	}
	m.byStatus[index].Add(1)
}

// Render returns Prometheus text exposition for /metrics.
func (m *WorkerMetrics) Render() string {
	if m == nil {
		m = &WorkerMetrics{}
	}
	var b strings.Builder
	fmt.Fprintf(&b,
		"# HELP kenri_worker_render_requests_total Total authenticated render requests.\n"+
			"# TYPE kenri_worker_render_requests_total counter\n"+
			"kenri_worker_render_requests_total %d\n"+
			"# HELP kenri_worker_render_errors_total Render requests that returned an error.\n"+
			"# TYPE kenri_worker_render_errors_total counter\n"+
			"kenri_worker_render_errors_total %d\n"+
			"# HELP kenri_worker_auth_failures_total Requests rejected by internal auth.\n"+
			"# TYPE kenri_worker_auth_failures_total counter\n"+
			"kenri_worker_auth_failures_total %d\n"+
			"# HELP kenri_worker_panics_total Handler panics recovered into a 500 response.\n"+
			"# TYPE kenri_worker_panics_total counter\n"+
			"kenri_worker_panics_total %d\n",
		m.RenderRequests.Load(), m.RenderErrors.Load(), m.AuthFailures.Load(), m.Panics.Load(),
	)
	b.WriteString("# HELP kenri_worker_requests_by_status_total Worker HTTP requests by response status class.\n" +
		"# TYPE kenri_worker_requests_by_status_total counter\n")
	for i, class := range statusClasses {
		fmt.Fprintf(&b, "kenri_worker_requests_by_status_total{status_class=%q} %d\n", class, m.byStatus[i].Load())
	}
	return b.String()
}

// TemplateIndex caches validated templates discovered under root and supports
// atomic, fail-safe hot reloading via Reload.
type TemplateIndex struct {
	mu       sync.RWMutex
	root     string
	rootReal string
	entries  map[string]FormTemplate
	lastErr  error
}

func newFailedTemplateIndex(templateRoot string, err error) *TemplateIndex {
	return &TemplateIndex{
		root:    templateRoot,
		entries: make(map[string]FormTemplate),
		lastErr: err,
	}
}

func (idx *TemplateIndex) Err() error {
	if idx == nil {
		return errIndexNotReady
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	return idx.lastErr
}

func loadTemplateEntries(templateRoot string) (string, map[string]FormTemplate, error) {
	if strings.TrimSpace(templateRoot) == "" {
		return "", nil, errInvalidTemplatePath
	}
	rootAbs, err := filepath.Abs(templateRoot)
	if err != nil {
		return "", nil, errInvalidTemplatePath
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil, errTemplateNotFound
		}
		return "", nil, errInvalidTemplatePath
	}
	rootInfo, err := os.Stat(rootReal)
	if err != nil || !rootInfo.IsDir() {
		return "", nil, errInvalidTemplatePath
	}

	entries := make(map[string]FormTemplate)
	err = filepath.WalkDir(rootReal, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if !strings.EqualFold(filepath.Ext(path), ".json") {
			return nil
		}
		safePath, ok := indexableTemplatePath(rootReal, path, d)
		if !ok {
			log.Printf("worker-packet: skipping template %s: not a regular file inside the template root", filepath.Base(path))
			return nil
		}
		tpl, err := readTemplateFile(safePath)
		if err != nil {
			return fmt.Errorf("load template %s: %w", filepath.Base(path), err)
		}
		entries[safePath] = tpl
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	return rootReal, entries, nil
}

// BuildTemplateIndex walks templateRoot once and caches all valid JSON templates.
func BuildTemplateIndex(templateRoot string) (*TemplateIndex, error) {
	rootReal, entries, err := loadTemplateEntries(templateRoot)
	if err != nil {
		return nil, err
	}

	return &TemplateIndex{
		root:     templateRoot,
		rootReal: rootReal,
		entries:  entries,
	}, nil
}

// Reload rebuilds the template index from disk off-lock and atomically swaps
// the cached entries on success. If loading or validation fails, the previous
// valid index remains active and the error is returned.
func (idx *TemplateIndex) Reload() error {
	if idx == nil {
		return errIndexNotReady
	}
	idx.mu.RLock()
	root := idx.root
	if root == "" {
		root = idx.rootReal
	}
	idx.mu.RUnlock()

	rootReal, entries, err := loadTemplateEntries(root)
	if err != nil {
		return err
	}

	idx.mu.Lock()
	idx.rootReal = rootReal
	idx.entries = entries
	idx.lastErr = nil
	idx.mu.Unlock()
	return nil
}

// indexableTemplatePath applies the same jail as ResolveTemplatePath to an entry
// found by the startup walk. WalkDir does not follow symlinks, but opening a
// symlinked file would, so a symlink is resolved first and skipped unless its
// target is a regular file inside rootReal; the template is then cached under
// that resolved path, which is the key Lookup uses. Other non-regular files
// (FIFOs, devices, sockets) are skipped so they are never opened.
func indexableTemplatePath(rootReal, path string, d fs.DirEntry) (string, bool) {
	if d.Type()&fs.ModeSymlink == 0 {
		return path, d.Type().IsRegular()
	}
	targetReal, err := filepath.EvalSymlinks(path)
	if err != nil || !isWithinRoot(rootReal, targetReal) {
		return "", false
	}
	info, err := os.Stat(targetReal)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	return targetReal, true
}

// Count returns the number of cached templates safely.
func (idx *TemplateIndex) Count() int {
	if idx == nil {
		return 0
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	return len(idx.entries)
}

// Lookup resolves rel through the symlink jail and returns a safe copy of the cached template.
func (idx *TemplateIndex) Lookup(rel string) (FormTemplate, error) {
	if idx == nil {
		return FormTemplate{}, errIndexNotReady
	}
	if strings.TrimSpace(rel) == "" || strings.ContainsRune(rel, '\x00') || filepath.IsAbs(rel) {
		return FormTemplate{}, errInvalidTemplatePath
	}

	idx.mu.RLock()
	rootReal := idx.rootReal
	lastErr := idx.lastErr
	idx.mu.RUnlock()
	if rootReal == "" && lastErr != nil {
		return FormTemplate{}, errIndexNotReady
	}

	resolved, resolveErr := ResolveTemplatePath(rootReal, rel)
	if resolveErr != nil && !errors.Is(resolveErr, errTemplateNotFound) {
		return FormTemplate{}, resolveErr
	}

	idx.mu.RLock()
	if idx.rootReal != rootReal {
		rootReal = idx.rootReal
		idx.mu.RUnlock()
		resolved, resolveErr = ResolveTemplatePath(rootReal, rel)
		if resolveErr != nil && !errors.Is(resolveErr, errTemplateNotFound) {
			return FormTemplate{}, resolveErr
		}
		idx.mu.RLock()
	}

	var tpl FormTemplate
	var ok bool
	if resolveErr == nil {
		tpl, ok = idx.entries[resolved]
	} else {
		// If the file or directory vanished on disk (for example during a failed reload),
		// fall back to the already-jailed cached entry for clean relative paths.
		cleaned := filepath.Clean(rel)
		if cleaned != "." && cleaned != ".." && !strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
			candidate := filepath.Join(rootReal, cleaned)
			if isWithinRoot(rootReal, candidate) {
				tpl, ok = idx.entries[candidate]
			}
		}
	}
	idx.mu.RUnlock()
	if !ok {
		return FormTemplate{}, errTemplateNotFound
	}
	tpl.Fields = maps.Clone(tpl.Fields)
	return tpl, nil
}

func isSafeVersionSegment(version string) bool {
	if strings.TrimSpace(version) == "" || version != strings.TrimSpace(version) {
		return false
	}
	if strings.ContainsRune(version, '\x00') || strings.ContainsAny(version, `/\`) {
		return false
	}
	if version == "." || version == ".." || strings.Contains(version, "..") {
		return false
	}
	return true
}

func templateLookupCandidates(rel, version string) ([]string, error) {
	cleaned := filepath.ToSlash(filepath.Clean(rel))
	if version == "" {
		return []string{cleaned}, nil
	}
	if !isSafeVersionSegment(version) {
		return nil, errInvalidTemplatePath
	}
	if strings.HasSuffix(cleaned, ".json") {
		stem := strings.TrimSuffix(cleaned, ".json")
		base := filepath.Base(stem)
		if !strings.Contains(base, "@") && base != version {
			return []string{
				stem + "@" + version + ".json",
				stem + "/" + version + ".json",
				cleaned,
			}, nil
		}
	}
	return []string{cleaned}, nil
}

// LookupVersioned resolves `<scheme>@<version>.json` then `<scheme>/<version>.json`
// before falling back to `<scheme>.json`, preserving symlink-jail and validation errors.
func (idx *TemplateIndex) LookupVersioned(rel, version string) (FormTemplate, string, error) {
	candidates, err := templateLookupCandidates(rel, version)
	if err != nil {
		return FormTemplate{}, "", err
	}
	for _, candidate := range candidates {
		tpl, lookupErr := idx.Lookup(candidate)
		if lookupErr == nil {
			return tpl, candidate, nil
		}
		if !errors.Is(lookupErr, errTemplateNotFound) {
			return FormTemplate{}, "", lookupErr
		}
	}
	return FormTemplate{}, "", errTemplateNotFound
}

func readTemplateFile(safePath string) (FormTemplate, error) {
	f, err := os.Open(safePath)
	if err != nil {
		if os.IsNotExist(err) {
			return FormTemplate{}, errTemplateNotFound
		}
		return FormTemplate{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return FormTemplate{}, err
	}
	if info.IsDir() {
		return FormTemplate{}, errInvalidTemplatePath
	}
	if info.Size() > maxTemplateBytes {
		return FormTemplate{}, errors.New("template exceeds maximum size")
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxTemplateBytes+1))
	if err != nil {
		return FormTemplate{}, err
	}
	if len(raw) > maxTemplateBytes {
		return FormTemplate{}, errors.New("template exceeds maximum size")
	}

	var tpl FormTemplate
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()

	if err := dec.Decode(&tpl); err != nil {
		return FormTemplate{}, fmt.Errorf("invalid template json: %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return FormTemplate{}, errors.New("invalid template json: unexpected data after object")
	}
	if tpl.Fields == nil {
		return FormTemplate{}, errors.New("template missing fields")
	}
	if strings.TrimSpace(tpl.SchemeID) == "" {
		return FormTemplate{}, errors.New("template missing scheme_id")
	}
	if strings.TrimSpace(tpl.Version) == "" {
		return FormTemplate{}, errors.New("template missing version")
	}
	for name, spec := range tpl.Fields {
		if strings.TrimSpace(spec.From) == "" {
			return FormTemplate{}, fmt.Errorf("template field %q missing source key", name)
		}
	}
	return tpl, nil
}

func isWithinRoot(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || filepath.IsAbs(rel) {
		return false
	}
	if strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return true
}

// ResolveTemplatePath enforces a strict canonical symlink-safe path jail under templateRoot (ADR-0007 / §6.4).
func ResolveTemplatePath(templateRoot, rel string) (string, error) {
	if strings.TrimSpace(templateRoot) == "" || strings.TrimSpace(rel) == "" {
		return "", errInvalidTemplatePath
	}
	if strings.ContainsRune(rel, '\x00') || filepath.IsAbs(rel) {
		return "", errInvalidTemplatePath
	}

	rootAbs, err := filepath.Abs(templateRoot)
	if err != nil {
		return "", errInvalidTemplatePath
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errTemplateNotFound
		}
		return "", errInvalidTemplatePath
	}

	cleaned := filepath.Clean(rel)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return "", errTemplateEscape
	}

	targetAbs, err := filepath.Abs(filepath.Join(rootReal, cleaned))
	if err != nil {
		return "", errInvalidTemplatePath
	}
	if !isWithinRoot(rootReal, targetAbs) {
		return "", errTemplateEscape
	}

	targetReal, err := filepath.EvalSymlinks(targetAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return "", errTemplateNotFound
		}
		return "", errTemplateEscape
	}
	if !isWithinRoot(rootReal, targetReal) {
		return "", errTemplateEscape
	}

	return targetReal, nil
}

// RenderWithIndex renders req using a pre-built TemplateIndex without walking disk per request.
func RenderWithIndex(idx *TemplateIndex, req RenderRequest) (RenderResponse, error) {
	if strings.TrimSpace(req.Template) == "" {
		return RenderResponse{}, errInvalidTemplatePath
	}
	if req.Data == nil {
		return RenderResponse{}, errors.New("data field is required")
	}

	tpl, matchedTemplate, err := idx.LookupVersioned(req.Template, req.Version)
	if err != nil {
		return RenderResponse{}, err
	}
	if req.Version != "" && tpl.Version != req.Version {
		return RenderResponse{}, fmt.Errorf("%w: template is %s", errVersionMismatch, tpl.Version)
	}

	rendered := make(map[string]any, len(tpl.Fields))
	for fieldName, spec := range tpl.Fields {
		if spec.From == "" {
			return RenderResponse{}, errors.New("template field missing source key")
		}
		val, ok := req.Data[spec.From]
		if !ok || val == nil {
			if spec.Required {
				return RenderResponse{}, fmt.Errorf("%w: %s", errMissingRequired, spec.From)
			}
			continue
		}
		rendered[fieldName] = val
	}

	return RenderResponse{
		SchemeID: tpl.SchemeID,
		Version:  tpl.Version,
		Template: filepath.ToSlash(filepath.Clean(matchedTemplate)),
		Fields:   rendered,
	}, nil
}

// RenderPacket validates the request, builds an index for templateRoot, and maps fields.
func RenderPacket(templateRoot string, req RenderRequest) (RenderResponse, error) {
	idx, err := BuildTemplateIndex(templateRoot)
	if err != nil {
		return RenderResponse{}, err
	}
	return RenderWithIndex(idx, req)
}

func authorizeBearer(expectedToken, header string) bool {
	if expectedToken == "" {
		return false
	}
	scheme, rest, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return false
	}
	provided := strings.TrimLeft(rest, " ")
	if provided == "" || strings.ContainsAny(provided, " \t") {
		return false
	}
	gotHash := sha256.Sum256([]byte(provided))
	wantHash := sha256.Sum256([]byte(expectedToken))
	return subtle.ConstantTimeCompare(gotHash[:], wantHash[:]) == 1
}

func parseMetricsAuthToken(raw string) (string, error) {
	if raw != "" && strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("%s must not be whitespace-only", metricsAuthEnvVar)
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" && len(trimmed) < minMetricsAuthTokenBytes {
		return "", fmt.Errorf("%s must be at least %d bytes when set", metricsAuthEnvVar, minMetricsAuthTokenBytes)
	}
	return trimmed, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

func isJSONContentType(header string) bool {
	if header == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(header)
	if err != nil {
		return false
	}
	return mediaType == "application/json"
}

// WorkerConfig configures the worker HTTP handler.
type WorkerConfig struct {
	AuthToken        string
	MetricsAuthToken string
	MetricsDisabled  bool
	Index            *TemplateIndex
	IndexErr         error
	Metrics          *WorkerMetrics
	// LogWriter receives one payload-free access log line per request.
	// Nil disables access logging; panic recovery is always on.
	LogWriter io.Writer
}

// NewMux constructs the HTTP router for the packet worker using templateRoot.
func NewMux(templateRoot string, authToken ...string) http.Handler {
	token := ""
	if len(authToken) > 0 {
		token = authToken[0]
	}
	idx, err := BuildTemplateIndex(templateRoot)
	return NewMuxWithConfig(WorkerConfig{
		AuthToken: token,
		Index:     idx,
		IndexErr:  err,
		Metrics:   &WorkerMetrics{},
	})
}

// NewMuxWithConfig constructs the HTTP router with caller-owned cache, auth, and metrics.
func NewMuxWithConfig(cfg WorkerConfig) http.Handler {
	metrics := cfg.Metrics
	if metrics == nil {
		metrics = &WorkerMetrics{}
	}
	mux := http.NewServeMux()

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if cfg.Index == nil || cfg.Index.Err() != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "not_ready"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"status":    "ready",
			"templates": cfg.Index.Count(),
		})
	})

	if !cfg.MetricsDisabled {
		mux.HandleFunc("/metrics", newMetricsHandler(metrics, strings.TrimSpace(cfg.MetricsAuthToken)))
	}

	mux.HandleFunc("/v1/render", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if !authorizeBearer(cfg.AuthToken, r.Header.Get("Authorization")) {
			metrics.AuthFailures.Add(1)
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid authorization token")
			return
		}
		metrics.RenderRequests.Add(1)

		if !isJSONContentType(r.Header.Get("Content-Type")) {
			metrics.RenderErrors.Add(1)
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodyBytes)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()

		var req RenderRequest
		if err := dec.Decode(&req); err != nil {
			metrics.RenderErrors.Add(1)
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds size limit")
				return
			}
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			metrics.RenderErrors.Add(1)
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must contain a single JSON object")
			return
		}

		resp, err := RenderWithIndex(cfg.Index, req)
		if err != nil {
			metrics.RenderErrors.Add(1)
			switch {
			case errors.Is(err, errIndexNotReady):
				writeError(w, http.StatusServiceUnavailable, "not_ready", "template index is unavailable")
			case errors.Is(err, errTemplateNotFound):
				writeError(w, http.StatusNotFound, "template_not_found", "requested template was not found")
			case errors.Is(err, errTemplateEscape), errors.Is(err, errInvalidTemplatePath):
				writeError(w, http.StatusBadRequest, "invalid_template", "invalid template identifier")
			case errors.Is(err, errMissingRequired):
				writeError(w, http.StatusUnprocessableEntity, "missing_required_field", "required template field is missing")
			case errors.Is(err, errVersionMismatch):
				writeError(w, http.StatusConflict, "version_mismatch", "template version does not match the requested version")
			case err.Error() == "data field is required":
				writeError(w, http.StatusBadRequest, "missing_data", "data object is required")
			default:
				writeError(w, http.StatusInternalServerError, "render_failed", "failed to render packet")
			}
			return
		}

		writeJSON(w, http.StatusOK, resp)
	})

	return withRecoveryAndAccessLog(mux, metrics, cfg.LogWriter)
}

func runCLI(templateRoot string, in io.Reader, out io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(in, maxRequestBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxRequestBodyBytes {
		return errors.New("request body exceeds size limit")
	}

	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	var req RenderRequest
	if err := dec.Decode(&req); err != nil {
		return fmt.Errorf("invalid JSON input: %w", err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("input must contain a single JSON object")
	}

	resp, err := RenderPacket(templateRoot, req)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(out)
	enc.SetIndent("", "  ")
	return enc.Encode(resp)
}

func parseBoolEnv(name, raw string) (bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false, nil
	}
	v, err := strconv.ParseBool(trimmed)
	if err != nil {
		return false, fmt.Errorf("invalid %s value %q: expected boolean", name, trimmed)
	}
	return v, nil
}

func newMetricsHandler(metrics *WorkerMetrics, authToken string) http.HandlerFunc {
	if metrics == nil {
		metrics = &WorkerMetrics{}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if authToken != "" && !authorizeBearer(authToken, r.Header.Get("Authorization")) {
			metrics.AuthFailures.Add(1)
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid authorization token")
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(metrics.Render()))
	}
}

func newMetricsServer(addr string, metrics *WorkerMetrics, authToken string, logWriter io.Writer) *http.Server {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", newMetricsHandler(metrics, strings.TrimSpace(authToken)))
	return newServer(addr, withRecoveryAndAccessLog(mux, metrics, logWriter))
}

// serveAll runs all servers until ctx is cancelled or any server fails,
// shutting down siblings cleanly on error.
func serveAll(ctx context.Context, shutdownWait time.Duration, servers ...*http.Server) error {
	if len(servers) == 0 {
		return nil
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	errCh := make(chan error, len(servers))
	for _, srv := range servers {
		go func(s *http.Server) {
			err := serve(runCtx, s, shutdownWait)
			if err != nil {
				cancel()
			}
			errCh <- err
		}(srv)
	}
	var firstErr error
	for range servers {
		if err := <-errCh; err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

// serve runs srv until ctx is cancelled, then drains in-flight requests within shutdownWait.
func serve(ctx context.Context, srv *http.Server, shutdownWait time.Duration) error {
	if shutdownWait <= 0 {
		shutdownWait = defaultShutdownWait
	}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()

	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownWait)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			_ = srv.Close()
			return err
		}
		if err := <-errCh; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

// startReloadWatcher listens on sigCh until ctx is cancelled, reloading idx on
// each signal and logging success or failure via logf. The returned channel
// closes when the goroutine exits.
func startReloadWatcher(ctx context.Context, sigCh <-chan os.Signal, idx *TemplateIndex, logf func(string, ...any)) <-chan struct{} {
	if logf == nil {
		logf = log.Printf
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-ctx.Done():
				return
			case _, ok := <-sigCh:
				if !ok {
					return
				}
				if err := idx.Reload(); err != nil {
					logf("worker-packet: template reload failed; keeping previous index (%d templates): %v", idx.Count(), err)
					continue
				}
				logf("worker-packet: template reload succeeded (%d templates)", idx.Count())
			}
		}
	}()
	return done
}

func serverAuthToken() (string, error) {
	token := strings.TrimSpace(os.Getenv(authEnvVar))
	if len(token) < minAuthTokenBytes {
		return "", fmt.Errorf("%s must be at least %d bytes for HTTP server mode", authEnvVar, minAuthTokenBytes)
	}
	return token, nil
}

func main() {
	templateRoot := flag.String("templates", envOrDefault("TEMPLATE_ROOT", defaultTemplateRoot), "root directory for form templates")
	addr := flag.String("addr", envOrDefault("ADDR", defaultListenAddr), "HTTP listen address")
	cliMode := flag.Bool("render", false, "read a single JSON RenderRequest from stdin and write the rendered packet to stdout")
	flag.Parse()

	if *cliMode {
		if err := runCLI(*templateRoot, os.Stdin, os.Stdout); err != nil {
			log.Fatalf("render failed: %v", err)
		}
		return
	}

	authToken, err := serverAuthToken()
	if err != nil {
		log.Fatal(err)
	}

	metricsDisabled, err := parseBoolEnv(metricsDisabledEnvVar, os.Getenv(metricsDisabledEnvVar))
	if err != nil {
		log.Fatal(err)
	}
	metricsAuthToken, err := parseMetricsAuthToken(os.Getenv(metricsAuthEnvVar))
	if err != nil {
		log.Fatal(err)
	}
	metricsAddr := strings.TrimSpace(os.Getenv(metricsAddrEnvVar))
	publicMetricsDisabled := metricsDisabled || metricsAddr != ""

	idx, idxErr := BuildTemplateIndex(*templateRoot)
	if idxErr != nil {
		log.Printf("template index initialization failed: %v", idxErr)
		idx = newFailedTemplateIndex(*templateRoot, idxErr)
	}

	metrics := &WorkerMetrics{}
	mux := NewMuxWithConfig(WorkerConfig{
		AuthToken:        authToken,
		MetricsAuthToken: metricsAuthToken,
		MetricsDisabled:  publicMetricsDisabled,
		Index:            idx,
		IndexErr:         idxErr,
		Metrics:          metrics,
		LogWriter:        os.Stderr,
	})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	reloadCh := make(chan os.Signal, 1)
	signal.Notify(reloadCh, syscall.SIGHUP)
	defer signal.Stop(reloadCh)
	reloadDone := startReloadWatcher(ctx, reloadCh, idx, log.Printf)

	srv := newServer(*addr, mux)
	log.Printf("worker-packet listening on %s", srv.Addr)
	if !metricsDisabled && metricsAddr != "" {
		metricsSrv := newMetricsServer(metricsAddr, metrics, metricsAuthToken, os.Stderr)
		log.Printf("worker-packet metrics listening on %s", metricsAddr)
		err = serveAll(ctx, defaultShutdownWait, srv, metricsSrv)
	} else {
		err = serve(ctx, srv, defaultShutdownWait)
	}
	stop()
	signal.Stop(reloadCh)
	<-reloadDone
	if err != nil {
		log.Fatalf("server failed: %v", err)
	}
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
