package monitor

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type robotsEntry struct {
	body      string
	allowAll  bool // robots.txt was 404: everything allowed
	fetchedAt time.Time
}

type robotsCall struct {
	done  chan struct{}
	entry robotsEntry
	err   error
}

// IsAllowedByRobots checks whether a path is allowed by robots.txt rules.
func IsAllowedByRobots(robotsTxt, path string) bool {
	return isAllowedByRobotsRules(robotsTxt, path)
}

func evalRobotsEntry(entry robotsEntry, path string) bool {
	if entry.allowAll {
		return true
	}
	return IsAllowedByRobots(entry.body, path)
}

// CheckRobots checks the origin's robots.txt for the requested URL.
// Concurrent checks for the same uncached origin share one in-flight fetch.
func (f *Fetcher) CheckRobots(ctx context.Context, rawURL string) (bool, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false, err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	if u.Host == "" {
		return false, fmt.Errorf("URL has no host")
	}
	if err := f.validateURL(u); err != nil {
		return false, err
	}
	if f.Client == nil {
		return false, fmt.Errorf("fetcher has no HTTP client")
	}

	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	origin := u.Scheme + "://" + strings.ToLower(u.Host)
	ttl := f.RobotsTTL
	if ttl <= 0 {
		ttl = time.Hour
	}

	f.mu.Lock()
	entry, hit := f.robots[origin]
	if hit && time.Since(entry.fetchedAt) < ttl {
		f.mu.Unlock()
		return evalRobotsEntry(entry, path), nil
	}
	if f.robotsCalls == nil {
		f.robotsCalls = map[string]*robotsCall{}
	}
	call, inFlight := f.robotsCalls[origin]
	if !inFlight {
		call = &robotsCall{done: make(chan struct{})}
		f.robotsCalls[origin] = call
	}
	f.mu.Unlock()

	if inFlight {
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-call.done:
			if call.err != nil {
				return false, call.err
			}
			return evalRobotsEntry(call.entry, path), nil
		}
	}

	defer func() {
		if r := recover(); r != nil {
			call.err = fmt.Errorf("robots fetch panic: %v", r)
		}
		if call.err == nil {
			f.storeRobots(origin, call.entry)
		}
		f.mu.Lock()
		delete(f.robotsCalls, origin)
		f.mu.Unlock()
		close(call.done)
	}()

	robotsURL := &url.URL{
		Scheme: u.Scheme,
		Host:   u.Host,
		Path:   "/robots.txt",
	}
	call.entry, call.err = f.fetchRobotsEntry(ctx, robotsURL.String())
	if call.err != nil {
		return false, call.err
	}
	return evalRobotsEntry(call.entry, path), nil
}

func (f *Fetcher) fetchRobotsEntry(ctx context.Context, robotsURL string) (robotsEntry, error) {
	resp, err := f.doWithRetry(ctx, func() (*http.Request, error) {
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, robotsURL, nil)
		if reqErr != nil {
			return nil, reqErr
		}
		req.Header.Set("User-Agent", UserAgent)
		return req, nil
	})
	if err != nil {
		return robotsEntry{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return robotsEntry{allowAll: true, fetchedAt: time.Now()}, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return robotsEntry{}, fmt.Errorf("robots.txt returned HTTP status %d", resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return robotsEntry{}, err
	}
	if len(body) > MaxResponseBytes {
		return robotsEntry{}, fmt.Errorf("robots.txt exceeds %d bytes", MaxResponseBytes)
	}
	return robotsEntry{body: string(body), fetchedAt: time.Now()}, nil
}

func (f *Fetcher) storeRobots(origin string, entry robotsEntry) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.robots == nil {
		f.robots = map[string]robotsEntry{}
	}
	if _, exists := f.robots[origin]; !exists {
		evictOldest(f.robots, MaxRobotsCacheSize)
	}
	f.robots[origin] = entry
}
