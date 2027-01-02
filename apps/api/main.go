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
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/SynthReaper/Kenri/packages/engine"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

const (
	maxBodyBytes          = 1 << 20 // 1 MB
	defaultWorkerTimeout  = 5 * time.Second
	workerAuthEnvVar      = "WORKER_PACKET_AUTH_TOKEN"
	workerURLEnvVar       = "PACKET_WORKER_URL"
	workerTimeoutEnvVar   = "PACKET_WORKER_TIMEOUT"
	workerVersionEnvVar   = "PACKET_WORKER_SEND_VERSION"
	metricsAuthEnvVar     = "METRICS_AUTH_TOKEN"
	metricsAddrEnvVar     = "METRICS_ADDR"
	metricsDisabledEnvVar = "METRICS_DISABLED"
	// minMetricsAuthTokenBytes matches the worker token rule: a short shared
	// secret for the metrics endpoint is as weak as a short worker token.
	minMetricsAuthTokenBytes = 32
)

// PacketWorkerConfig configures forwarding from POST /v1/packets to worker-packet.
type PacketWorkerConfig struct {
	URL        string
	AuthToken  string
	Timeout    time.Duration
	HTTPClient *http.Client
	// SendVersion makes the API pin the scheme version in the worker payload. A
	// worker built before the version field existed rejects unknown JSON fields,
	// so this stays off until every worker has been upgraded.
	SendVersion bool
}

// APIConfig groups optional dependencies for NewMuxWithConfig.
type APIConfig struct {
	CatalogRoot      string
	Metrics          *Metrics
	MetricsAuthToken string
	MetricsDisabled  bool
	Worker           PacketWorkerConfig
}

type SchemeEntry struct {
	ID           string   `json:"id"`
	Jurisdiction string   `json:"jurisdiction"`
	Authority    string   `json:"authority"`
	Categories   []string `json:"categories"`
	Versions     []string `json:"versions"`
}

type evaluateRequest struct {
	Rulepack     *engine.Rulepack `json:"rulepack"`
	Inputs       engine.Inputs    `json:"inputs"`
	AsOf         string           `json:"as_of"`
	IncludeHints *bool            `json:"include_hints,omitempty"`
}

type screenRequest struct {
	Jurisdiction string            `json:"jurisdiction,omitempty"`
	Rulepacks    []engine.Rulepack `json:"rulepacks,omitempty"`
	Inputs       engine.Inputs     `json:"inputs"`
	AsOf         string            `json:"as_of"`
	IncludeHints *bool             `json:"include_hints,omitempty"`
}
type packetRequest struct {
	SchemeID string        `json:"scheme_id"`
	Version  string        `json:"version"`
	Inputs   engine.Inputs `json:"inputs"`
	AsOf     string        `json:"as_of"`
	Consent  bool          `json:"consent"`
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	setSecurityHeaders(w)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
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

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

// loadCatalogAndIndex loads every rulepack under root once and produces both
// the public SchemeEntry catalog and the read-only screening index.
func loadCatalogAndIndex(root string) ([]SchemeEntry, *engine.SchemeIndex, error) {
	files, err := rpfile.FindRulepacks(root)
	if err != nil {
		return nil, nil, fmt.Errorf("find catalog rulepacks: %w", err)
	}
	if len(files) == 0 {
		return nil, nil, fmt.Errorf("no rulepacks found in catalog %q", root)
	}
	sort.Strings(files)

	byID := map[string]*SchemeEntry{}
	var order []string
	rulepacks := make([]*engine.Rulepack, 0, len(files))
	for _, path := range files {
		doc, err := rpfile.Load(path)
		if err != nil {
			return nil, nil, fmt.Errorf("load catalog rulepack %s: %w", path, err)
		}
		rp := doc.Rulepack
		if rp.ID == "" {
			return nil, nil, fmt.Errorf("catalog rulepack %s missing id", path)
		}
		entry, ok := byID[rp.ID]
		if !ok {
			entry = &SchemeEntry{ID: rp.ID, Jurisdiction: rp.Jurisdiction, Authority: rp.Authority}
			byID[rp.ID] = entry
			order = append(order, rp.ID)
			schemePath := filepath.Join(filepath.Dir(path), "scheme.yaml")
			scheme, schemeErr := rpfile.LoadScheme(schemePath)
			if schemeErr != nil && !errors.Is(schemeErr, fs.ErrNotExist) {
				// A scheme file that exists but cannot be read is a broken
				// catalog, not a missing optional file.
				return nil, nil, fmt.Errorf("load scheme %s: %w", schemePath, schemeErr)
			}
			if schemeErr == nil && scheme.ID == rp.ID {
				entry.Categories = scheme.Categories
				if entry.Authority == "" {
					entry.Authority = scheme.Authority
				}
				if entry.Jurisdiction == "" {
					entry.Jurisdiction = scheme.Jurisdiction
				}
			}
		}
		if rp.Version != "" {
			entry.Versions = append(entry.Versions, rp.Version)
		}
		rpCopy := rp
		rulepacks = append(rulepacks, &rpCopy)
	}

	out := make([]SchemeEntry, 0, len(order))
	for _, id := range order {
		entry := byID[id]
		sort.Strings(entry.Versions)
		if entry.Categories == nil {
			entry.Categories = []string{}
		}
		if entry.Versions == nil {
			entry.Versions = []string{}
		}
		out = append(out, *entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, engine.BuildSchemeIndex(rulepacks), nil
}

// catalogLookup answers the two questions the public catalog endpoints ask on
// every request: which entry has this ID, and does this entry match a search
// term. Both are built once, next to the catalog, so neither endpoint has to
// rescan the whole catalog or lower-case the same strings again.
type catalogLookup struct {
	byID   map[string]SchemeEntry
	search []string // lower-cased "ID Authority", in catalog order
}

func newCatalogLookup(catalog []SchemeEntry) catalogLookup {
	l := catalogLookup{
		byID:   make(map[string]SchemeEntry, len(catalog)),
		search: make([]string, len(catalog)),
	}
	for i, entry := range catalog {
		l.byID[entry.ID] = entry
		l.search[i] = strings.ToLower(entry.ID + " " + entry.Authority)
	}
	return l
}

// schemeVersionSet indexes the catalog as scheme ID -> published versions, so
// packet requests can only name a scheme and version that were loaded.
func schemeVersionSet(catalog []SchemeEntry) map[string]map[string]bool {
	out := make(map[string]map[string]bool, len(catalog))
	for _, entry := range catalog {
		versions := make(map[string]bool, len(entry.Versions))
		for _, v := range entry.Versions {
			versions[v] = true
		}
		out[entry.ID] = versions
	}
	return out
}

// packetWorkerClient returns the HTTP client used for the packet worker. It
// never follows redirects: a redirect from the worker is returned as-is and
// treated as a failed render, so the bearer token and payload are only ever
// sent to the configured worker URL. A caller-supplied client is copied rather
// than modified.
func packetWorkerClient(base *http.Client, timeout time.Duration) *http.Client {
	var client http.Client
	if base != nil {
		client = *base
	} else {
		client = http.Client{Timeout: timeout}
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &client
}

// loadCatalog builds the scheme catalog from the rulepacks under root.
func loadCatalog(root string) ([]SchemeEntry, error) {
	catalog, _, err := loadCatalogAndIndex(root)
	return catalog, err
}

// loadSchemeIndex loads the repository rulepacks once and builds a screening index.
func loadSchemeIndex(root string) (*engine.SchemeIndex, error) {
	_, idx, err := loadCatalogAndIndex(root)
	return idx, err
}

func workerConfigFromEnv() (PacketWorkerConfig, error) {
	return readWorkerConfig(true)
}

// readWorkerConfig builds the worker configuration from the environment. With
// strict set, an invalid timeout is an error, which is what the shipped startup
// path wants. With strict clear, an invalid timeout keeps the valid worker URL
// and token and falls back to the default timeout, so the convenience wrappers
// do not silently disable the packet worker.
func readWorkerConfig(strict bool) (PacketWorkerConfig, error) {
	timeout := defaultWorkerTimeout
	if raw := strings.TrimSpace(os.Getenv(workerTimeoutEnvVar)); raw != "" {
		parsed, err := time.ParseDuration(raw)
		if err != nil {
			if strict {
				return PacketWorkerConfig{}, fmt.Errorf("invalid %s value %q: %w", workerTimeoutEnvVar, raw, err)
			}
		} else if parsed <= 0 {
			if strict {
				return PacketWorkerConfig{}, fmt.Errorf("invalid %s value %q: must be positive", workerTimeoutEnvVar, raw)
			}
		} else {
			timeout = parsed
		}
	}
	sendVersion := false
	if raw := strings.TrimSpace(os.Getenv(workerVersionEnvVar)); raw != "" {
		if parsed, err := strconv.ParseBool(raw); err == nil {
			sendVersion = parsed
		}
	}
	return PacketWorkerConfig{
		URL:         strings.TrimRight(strings.TrimSpace(os.Getenv(workerURLEnvVar)), "/"),
		AuthToken:   strings.TrimSpace(os.Getenv(workerAuthEnvVar)),
		Timeout:     timeout,
		SendVersion: sendVersion,
	}, nil
}

func validWorkerRenderURL(base string) (string, bool) {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return "", false
	}
	return trimmed + "/v1/render", true
}

// NewMux returns the stateless Tier 1 HTTP handler (zero request-body logging).
func NewMux(catalogRoot ...string) http.Handler {
	return NewMuxWithMetrics(&Metrics{}, catalogRoot...)
}

// NewMuxWithMetrics is NewMux with caller-owned metrics so /metrics reports
// the same counters the middleware updates.
func NewMuxWithMetrics(metrics *Metrics, catalogRoot ...string) http.Handler {
	root := os.Getenv("KENRI_CATALOG_ROOT")
	if root == "" {
		root = "../../rulepacks"
	}
	if len(catalogRoot) > 0 && catalogRoot[0] != "" {
		root = catalogRoot[0]
	}
	// An invalid PACKET_WORKER_TIMEOUT must not throw away a valid worker URL
	// and token here; main() keeps the fail-fast behaviour.
	worker, _ := readWorkerConfig(false)
	return NewMuxWithConfig(APIConfig{
		CatalogRoot: root,
		Metrics:     metrics,
		Worker:      worker,
	})
}

// NewMuxWithConfig builds the API handler with single-pass rulepack loading and
// injectable packet-worker configuration.
func NewMuxWithConfig(cfg APIConfig) http.Handler {
	root := cfg.CatalogRoot
	if root == "" {
		root = os.Getenv("KENRI_CATALOG_ROOT")
		if root == "" {
			root = "../../rulepacks"
		}
	}
	metrics := cfg.Metrics
	if metrics == nil {
		metrics = &Metrics{}
	}
	catalog, schemeIndex, loadErr := loadCatalogAndIndex(root)
	catalogErr := loadErr
	indexErr := loadErr

	workerURL, workerConfigured := validWorkerRenderURL(cfg.Worker.URL)
	workerToken := strings.TrimSpace(cfg.Worker.AuthToken)
	workerTimeout := cfg.Worker.Timeout
	if workerTimeout <= 0 {
		workerTimeout = defaultWorkerTimeout
	}
	workerClient := packetWorkerClient(cfg.Worker.HTTPClient, workerTimeout)
	workerSendVersion := cfg.Worker.SendVersion
	catalogVersions := schemeVersionSet(catalog)
	lookup := newCatalogLookup(catalog)

	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok"})
	})

	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil || indexErr != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"status": "not_ready"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "ready", "schemes": len(catalog)})
	})

	if !cfg.MetricsDisabled {
		mux.HandleFunc("GET /metrics", newMetricsHandler(metrics, strings.TrimSpace(cfg.MetricsAuthToken)))
	}

	mux.HandleFunc("GET /v1/schemes", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil {
			writeError(w, http.StatusServiceUnavailable, "catalog_unavailable", "scheme catalog is unavailable")
			return
		}
		q := r.URL.Query()
		jur := strings.TrimSpace(q.Get("jurisdiction"))
		cat := strings.TrimSpace(q.Get("category"))
		search := strings.ToLower(strings.TrimSpace(q.Get("q")))

		page, _ := strconv.Atoi(q.Get("page"))
		if page < 1 {
			page = 1
		}
		perPage, _ := strconv.Atoi(q.Get("per_page"))
		if perPage < 1 || perPage > 100 {
			perPage = 20
		}

		var filtered []SchemeEntry
		for i, s := range catalog {
			if jur != "" && !strings.EqualFold(s.Jurisdiction, jur) {
				continue
			}
			if cat != "" {
				foundCat := false
				for _, c := range s.Categories {
					if strings.EqualFold(c, cat) {
						foundCat = true
						break
					}
				}
				if !foundCat {
					continue
				}
			}
			if search != "" && !strings.Contains(lookup.search[i], search) {
				continue
			}
			filtered = append(filtered, s)
		}

		total := len(filtered)

		// Clamp the page offset before multiplication
		// to prevent integer overflow.
		start := total

		if page-1 <= total/perPage {
			start = (page - 1) * perPage
		}

		// Calculate the end without overflowing.
		end := total

		if perPage <= total-start {
			end = start + perPage
		}
		totalPages := (total + perPage - 1) / perPage
		if totalPages == 0 {
			totalPages = 1
		}
		pageItems := filtered[start:end]
		if pageItems == nil {
			pageItems = []SchemeEntry{}
		}

		writeJSON(w, http.StatusOK, map[string]any{
			"data": pageItems,
			"meta": map[string]int{
				"total":       total,
				"page":        page,
				"per_page":    perPage,
				"total_pages": totalPages,
			},
		})
	})

	mux.HandleFunc("GET /v1/schemes/{id}/versions", func(w http.ResponseWriter, r *http.Request) {
		if catalogErr != nil {
			writeError(w, http.StatusServiceUnavailable, "catalog_unavailable", "scheme catalog is unavailable")
			return
		}
		id := r.PathValue("id")
		if s, ok := lookup.byID[id]; ok {
			writeJSON(w, http.StatusOK, map[string]any{
				"data": map[string]any{
					"scheme_id": s.ID,
					"versions":  s.Versions,
				},
			})
			return
		}
		writeError(w, http.StatusNotFound, "scheme_not_found", "scheme not found")
	})

	mux.HandleFunc("POST /v1/evaluate", func(w http.ResponseWriter, r *http.Request) {
		if !isJSONContentType(r.Header.Get("Content-Type")) {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
		var req evaluateRequest
		if err := decodeSingleJSON(r.Body, &req); err != nil {
			writeDecodeError(w, err)
			return
		}
		if req.Rulepack == nil {
			writeError(w, http.StatusUnprocessableEntity, "missing_rulepack", "rulepack is required")
			return
		}
		includeHints := true
		if req.IncludeHints != nil {
			includeHints = *req.IncludeHints
		}
		dec, err := engine.Evaluate(req.Rulepack, req.Inputs, req.AsOf, engine.Options{IncludeHints: includeHints})
		if err != nil {
			writeError(w, http.StatusUnprocessableEntity, "evaluation_error", err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": dec})
	})

	mux.HandleFunc(
		"POST /v1/screen",
		func(w http.ResponseWriter, r *http.Request) {
			if !isJSONContentType(r.Header.Get("Content-Type")) {
				writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
				return
			}
			r.Body = http.MaxBytesReader(
				w,
				r.Body,
				maxBodyBytes,
			)

			var req screenRequest

			if err := decodeSingleJSON(r.Body, &req); err != nil {
				writeDecodeError(w, err)
				return
			}

			if _, err := time.Parse(
				"2006-01-02",
				req.AsOf,
			); err != nil {
				writeError(
					w,
					http.StatusUnprocessableEntity,
					"invalid_as_of",
					"as_of must be a valid YYYY-MM-DD date",
				)
				return
			}

			jurisdiction := strings.ToUpper(
				strings.TrimSpace(req.Jurisdiction),
			)

			includeHints := true
			if req.IncludeHints != nil {
				includeHints = *req.IncludeHints
			}
			options := engine.Options{
				IncludeHints: includeHints,
			}

			var decisions []engine.Decision
			var err error

			if len(req.Rulepacks) > 0 {
				// Preserve existing explicit-rulepack screening.
				rulepacks := make(
					[]*engine.Rulepack,
					0,
					len(req.Rulepacks),
				)

				for i := range req.Rulepacks {
					rulepacks = append(
						rulepacks,
						&req.Rulepacks[i],
					)
				}

				index := engine.BuildSchemeIndex(rulepacks)

				decisions, err = index.ScreenExplicit(
					jurisdiction,
					req.Inputs,
					req.AsOf,
					options,
				)
			} else {
				// Use the server-side catalog.
				if indexErr != nil {
					writeError(
						w,
						http.StatusServiceUnavailable,
						"catalog_unavailable",
						"screening catalog is unavailable",
					)
					return
				}

				decisions, err = schemeIndex.Screen(
					jurisdiction,
					req.Inputs,
					req.AsOf,
					options,
				)
			}

			if err != nil {
				writeError(
					w,
					http.StatusUnprocessableEntity,
					"evaluation_error",
					"unable to evaluate screening request",
				)
				return
			}

			// Map iteration order is not deterministic.
			// Sort decisions for a stable API response.
			sort.SliceStable(
				decisions,
				func(i, j int) bool {
					if decisions[i].SchemeID == decisions[j].SchemeID {
						return decisions[i].Version <
							decisions[j].Version
					}

					return decisions[i].SchemeID <
						decisions[j].SchemeID
				},
			)

			if decisions == nil {
				decisions = []engine.Decision{}
			}

			writeJSON(
				w,
				http.StatusOK,
				map[string]any{
					"data": decisions,
				},
			)
		},
	)
	mux.HandleFunc("POST /v1/packets", func(
		w http.ResponseWriter,
		r *http.Request,
	) {
		if !isJSONContentType(r.Header.Get("Content-Type")) {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}
		r.Body = http.MaxBytesReader(
			w,
			r.Body,
			maxBodyBytes,
		)

		var req packetRequest

		if err := decodeSingleJSON(r.Body, &req); err != nil {
			writeDecodeError(w, err)
			return
		}

		if strings.TrimSpace(req.SchemeID) == "" ||
			strings.TrimSpace(req.Version) == "" {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"invalid_packet_request",
				"scheme_id and version are required",
			)
			return
		}

		schemeID := strings.TrimSpace(req.SchemeID)
		version := strings.TrimSpace(req.Version)
		if catalogErr != nil {
			writeError(w, http.StatusServiceUnavailable, "catalog_unavailable", "scheme catalog is unavailable")
			return
		}
		versions, knownScheme := catalogVersions[schemeID]
		if !knownScheme {
			writeError(w, http.StatusUnprocessableEntity, "unknown_scheme", "scheme_id is not in the catalog")
			return
		}
		if !versions[version] {
			writeError(w, http.StatusUnprocessableEntity, "unknown_version", "version is not published for this scheme")
			return
		}

		if !req.Consent {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"consent_required",
				"explicit consent is required",
			)
			return
		}

		if _, err := time.Parse("2006-01-02", req.AsOf); err != nil {
			writeError(
				w,
				http.StatusUnprocessableEntity,
				"invalid_as_of",
				"as_of must be a valid YYYY-MM-DD date",
			)
			return
		}

		if !workerConfigured || workerToken == "" {
			writeError(
				w,
				http.StatusServiceUnavailable,
				"packet_service_unavailable",
				"packet generation service is unavailable",
			)
			return
		}

		if strings.ContainsAny(schemeID, `/\`) || strings.Contains(schemeID, "..") || strings.ContainsRune(schemeID, '\x00') ||
			strings.ContainsAny(version, `/\`) || strings.Contains(version, "..") || strings.ContainsRune(version, '\x00') {
			writeError(w, http.StatusUnprocessableEntity, "invalid_packet_request", "invalid scheme_id or version")
			return
		}

		inputs := req.Inputs
		if inputs == nil {
			inputs = engine.Inputs{}
		}
		upstreamRequest := map[string]any{
			"template": schemeID + ".json",
			"data":     inputs,
		}
		if workerSendVersion {
			// The worker must render this version, not whichever one it has. Only
			// sent once every worker in the fleet understands the field.
			upstreamRequest["version"] = version
		}
		upstreamPayload, err := json.Marshal(upstreamRequest)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "packet_render_failed", "unable to prepare packet request")
			return
		}

		reqCtx, cancel := context.WithTimeout(r.Context(), workerTimeout)
		defer cancel()

		upReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, workerURL, bytes.NewReader(upstreamPayload))
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "packet_service_unavailable", "packet generation service is unavailable")
			return
		}
		upReq.Header.Set("Content-Type", "application/json")
		upReq.Header.Set("Authorization", "Bearer "+workerToken)
		if reqID := requestIDFromRequest(r); reqID != "" {
			upReq.Header.Set("X-Request-Id", reqID)
		}

		upResp, err := workerClient.Do(upReq)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
				metrics.RecordPacketOutcome("timeout")
				writeError(w, http.StatusGatewayTimeout, "packet_timeout", "packet generation timed out")
				return
			}
			metrics.RecordPacketOutcome("error")
			writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation service failed")
			return
		}
		defer upResp.Body.Close()

		rawBody, err := io.ReadAll(io.LimitReader(upResp.Body, maxBodyBytes+1))
		if err != nil || len(rawBody) > maxBodyBytes {
			if err != nil && (errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded)) {
				metrics.RecordPacketOutcome("timeout")
			} else {
				metrics.RecordPacketOutcome("error")
			}
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}

		if upResp.StatusCode != http.StatusOK {
			switch upResp.StatusCode {
			case http.StatusNotFound:
				metrics.RecordPacketOutcome("not_found")
				writeError(w, http.StatusNotFound, "template_not_found", "packet template not found")
			case http.StatusUnprocessableEntity:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusUnprocessableEntity, "missing_required_field", "required packet field is missing")
			case http.StatusBadRequest:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusBadRequest, "invalid_packet_request", "packet request was rejected")
			case http.StatusRequestEntityTooLarge:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "packet request is too large")
			case http.StatusConflict:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusBadGateway, "packet_version_mismatch", "packet service has a different version")
			case http.StatusServiceUnavailable:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusServiceUnavailable, "packet_service_unavailable", "packet generation service is unavailable")
			case http.StatusUnauthorized, http.StatusForbidden:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation service unavailable")
			default:
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusBadGateway, "packet_worker_error", "packet generation failed")
			}
			return
		}

		if !isJSONContentType(upResp.Header.Get("Content-Type")) {
			metrics.RecordPacketOutcome("error")
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}

		var rendered map[string]any
		if err := json.Unmarshal(rawBody, &rendered); err != nil {
			metrics.RecordPacketOutcome("error")
			writeError(w, http.StatusBadGateway, "packet_worker_error", "invalid response from packet service")
			return
		}
		if workerSendVersion {
			if got, _ := rendered["version"].(string); got != version {
				metrics.RecordPacketOutcome("error")
				writeError(w, http.StatusBadGateway, "packet_version_mismatch", "packet service returned a different version")
				return
			}
		}
		metrics.RecordPacketOutcome("ok")

		writeJSON(w, http.StatusOK, map[string]any{"data": rendered})
	})
	return mux
}

// authorizeBearer checks Authorization: Bearer <token> in constant time
// (case-insensitive scheme and one or more ASCII space separators per RFC 6750/9110).
// Hashing both inputs prevents leaking token length through early exit.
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

// decodeSingleJSON decodes exactly one JSON value and rejects anything after it,
// so a body like `{"a":1}{"b":2}` is a bad request instead of silently ignoring
// the second value. If the body goes over its size limit, the returned error is
// the *http.MaxBytesError, even when the limit is hit after the first value.
func decodeSingleJSON(body io.Reader, dst any) error {
	dec := json.NewDecoder(body)
	if err := dec.Decode(dst); err != nil {
		return err
	}
	_, err := dec.Token()
	if errors.Is(err, io.EOF) {
		return nil
	}
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		return err
	}
	return errors.New("unexpected data after the JSON body")
}

// writeDecodeError answers a decodeSingleJSON error: 413 when the body is over
// the size limit, 400 for any other bad body.
func writeDecodeError(w http.ResponseWriter, err error) {
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds size limit")
		return
	}
	writeError(w, http.StatusBadRequest, "invalid_json", "malformed request body")
}

func parseMetricsAuthToken(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if raw != "" && trimmed == "" {
		return "", fmt.Errorf("%s must not be whitespace-only", metricsAuthEnvVar)
	}
	if trimmed != "" && len(trimmed) < minMetricsAuthTokenBytes {
		return "", fmt.Errorf("%s must be at least %d bytes when set", metricsAuthEnvVar, minMetricsAuthTokenBytes)
	}
	return trimmed, nil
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

func newMetricsHandler(metrics *Metrics, authToken string) http.HandlerFunc {
	if metrics == nil {
		metrics = &Metrics{}
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if authToken != "" && !authorizeBearer(authToken, r.Header.Get("Authorization")) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid authorization token")
			return
		}
		setSecurityHeaders(w)
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(metrics.Render()))
	}
}

func newMetricsServer(addr string, metrics *Metrics, authToken string, rl *RateLimiter, logWriter io.Writer) *http.Server {
	if metrics == nil {
		metrics = &Metrics{}
	}
	token := strings.TrimSpace(authToken)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /metrics", newMetricsHandler(metrics, token))
	var metricsRL *RateLimiter
	if token != "" {
		metricsRL = rl
	}
	handler := WithCORSHeaders(
		wrapWithMiddleware(mux, metricsRL, metrics, logWriter, nil, token != "", mux),
		nil,
	)
	return newServer(addr, handler)
}

// serveAll runs all servers until ctx is cancelled or any server fails,
// shutting down siblings cleanly on error.
func serveAll(ctx context.Context, servers ...*http.Server) error {
	if len(servers) == 0 {
		return nil
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	errCh := make(chan error, len(servers))
	for _, srv := range servers {
		go func(s *http.Server) {
			err := serve(runCtx, s)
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

// newServer builds the HTTP server with bounded timeouts so slow or
// stalled clients cannot hold connections open indefinitely.
func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

// serve runs srv until ctx is cancelled (SIGINT/SIGTERM in main), then
// drains in-flight requests with a bounded graceful shutdown.
func serve(ctx context.Context, srv *http.Server) error {
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	select {
	case err := <-errCh:
		if err == http.ErrServerClosed {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			_ = srv.Close()
			return err
		}
		if err := <-errCh; err != http.ErrServerClosed {
			return err
		}
		return nil
	}
}

func main() {
	catalogFlag := flag.String("catalog", "", "rulepack catalog root (overrides KENRI_CATALOG_ROOT)")
	flag.Parse()

	addr := ":8080"
	if v := os.Getenv("PORT"); v != "" {
		addr = ":" + v
	}

	trusted, err := ParseTrustedProxies(os.Getenv("TRUSTED_PROXY_CIDRS"))
	if err != nil {
		log.Fatal(err)
	}

	corsOrigins, err := ParseCORSAllowedOrigins(os.Getenv("CORS_ALLOWED_ORIGINS"))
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

	metrics := &Metrics{}
	limiter := NewRateLimiter(60)
	worker, err := workerConfigFromEnv()
	if err != nil {
		log.Fatalf("api: %v", err)
	}
	mux := NewMuxWithConfig(APIConfig{
		CatalogRoot:      *catalogFlag,
		Metrics:          metrics,
		MetricsAuthToken: metricsAuthToken,
		MetricsDisabled:  publicMetricsDisabled,
		Worker:           worker,
	})
	routeMux, _ := mux.(*http.ServeMux)
	handler := WithCORSHeaders(
		wrapWithMiddleware(
			WithCORSPreflight(mux, corsOrigins),
			limiter,
			metrics,
			os.Stdout,
			trusted,
			publicMetricsDisabled || metricsAuthToken != "",
			routeMux,
		),
		corsOrigins,
	)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	srv := newServer(addr, handler)
	log.Printf("kenri-api listening on %s (stateless, zero body logging)", addr)
	if !metricsDisabled && metricsAddr != "" {
		metricsSrv := newMetricsServer(metricsAddr, metrics, metricsAuthToken, NewRateLimiter(60), os.Stdout)
		log.Printf("kenri-api metrics listening on %s", metricsAddr)
		if err := serveAll(ctx, srv, metricsSrv); err != nil {
			log.Fatal(err)
		}
		return
	}
	if err := serve(ctx, srv); err != nil {
		log.Fatal(err)
	}
}
