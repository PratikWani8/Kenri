package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultTemplateRoot = "packages/form-templates"
	defaultListenAddr   = ":8082"
	maxRequestBodyBytes = 1 << 20 // 1 MiB
	maxTemplateBytes    = 2 << 20 // 2 MiB
)

var (
	errInvalidTemplatePath = errors.New("invalid template path")
	errTemplateEscape      = errors.New("template path escapes jail")
	errTemplateNotFound    = errors.New("template not found")
	errMissingRequired     = errors.New("missing required template field")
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
}

// RenderResponse is the JSON packet returned after rendering a validated template.
type RenderResponse struct {
	SchemeID string         `json:"scheme_id"`
	Version  string         `json:"version"`
	Template string         `json:"template"`
	Fields   map[string]any `json:"fields"`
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

// RenderPacket validates the request, resolves the template inside templateRoot, and maps fields.
func RenderPacket(templateRoot string, req RenderRequest) (RenderResponse, error) {
	if strings.TrimSpace(req.Template) == "" {
		return RenderResponse{}, errInvalidTemplatePath
	}
	if req.Data == nil {
		return RenderResponse{}, errors.New("data field is required")
	}

	resolved, err := ResolveTemplatePath(templateRoot, req.Template)
	if err != nil {
		return RenderResponse{}, err
	}

	rootAbs, err := filepath.Abs(templateRoot)
	if err != nil {
		return RenderResponse{}, errInvalidTemplatePath
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if os.IsNotExist(err) {
			return RenderResponse{}, errTemplateNotFound
		}
		return RenderResponse{}, errInvalidTemplatePath
	}

	// Match the validated canonical path against entries actually present under rootReal
	// so filesystem operations never consume a user-controlled path directly.
	var safePath string
	var matchedDir bool
	err = filepath.WalkDir(rootReal, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == resolved {
			if d.IsDir() {
				matchedDir = true
				return fs.SkipAll
			}
			safePath = path
			return fs.SkipAll
		}
		return nil
	})
	if err != nil {
		return RenderResponse{}, err
	}
	if matchedDir {
		return RenderResponse{}, errInvalidTemplatePath
	}
	if safePath == "" {
		return RenderResponse{}, errTemplateNotFound
	}

	f, err := os.Open(safePath)
	if err != nil {
		if os.IsNotExist(err) {
			return RenderResponse{}, errTemplateNotFound
		}
		return RenderResponse{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return RenderResponse{}, err
	}
	if info.IsDir() {
		return RenderResponse{}, errInvalidTemplatePath
	}
	if info.Size() > maxTemplateBytes {
		return RenderResponse{}, errors.New("template exceeds maximum size")
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxTemplateBytes+1))
	if err != nil {
		return RenderResponse{}, err
	}
	if len(raw) > maxTemplateBytes {
		return RenderResponse{}, errors.New("template exceeds maximum size")
	}

	var tpl FormTemplate
	if err := json.Unmarshal(raw, &tpl); err != nil {
		return RenderResponse{}, fmt.Errorf("invalid template json: %w", err)
	}
	if tpl.Fields == nil {
		return RenderResponse{}, errors.New("template missing fields")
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
		Template: filepath.ToSlash(filepath.Clean(req.Template)),
		Fields:   rendered,
	}, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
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

// NewMux constructs the HTTP router for the packet worker.
func NewMux(templateRoot string) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("/v1/render", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
			return
		}
		if !isJSONContentType(r.Header.Get("Content-Type")) {
			writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodyBytes)
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()

		var req RenderRequest
		if err := dec.Decode(&req); err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writeError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds size limit")
				return
			}
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must be valid JSON")
			return
		}
		if err := dec.Decode(&struct{}{}); err != io.EOF {
			writeError(w, http.StatusBadRequest, "invalid_json", "request body must contain a single JSON object")
			return
		}

		resp, err := RenderPacket(templateRoot, req)
		if err != nil {
			switch {
			case errors.Is(err, errTemplateNotFound):
				writeError(w, http.StatusNotFound, "template_not_found", "requested template was not found")
			case errors.Is(err, errTemplateEscape), errors.Is(err, errInvalidTemplatePath):
				writeError(w, http.StatusBadRequest, "invalid_template", "invalid template identifier")
			case errors.Is(err, errMissingRequired):
				writeError(w, http.StatusUnprocessableEntity, "missing_required_field", "required template field is missing")
			case err.Error() == "data field is required":
				writeError(w, http.StatusBadRequest, "missing_data", "data object is required")
			default:
				writeError(w, http.StatusInternalServerError, "render_failed", "failed to render packet")
			}
			return
		}

		writeJSON(w, http.StatusOK, resp)
	})

	return mux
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

	srv := &http.Server{
		Addr:              *addr,
		Handler:           NewMux(*templateRoot),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	log.Printf("worker-packet listening on %s", srv.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server failed: %v", err)
	}
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
