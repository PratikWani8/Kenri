package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/SynthReaper/Kenri/apps/monitor"
	"github.com/SynthReaper/Kenri/packages/engine/rpfile"
)

type freshnessOptions struct {
	jsonOut      bool
	failOnAlerts bool
}

type freshnessReport struct {
	Rulepacks    int                `json:"rulepacks"`
	ReviewAlerts int                `json:"review_alerts"`
	SourceAlerts int                `json:"source_alerts"`
	Errors       int                `json:"errors"`
	Findings     []freshnessFinding `json:"findings"`
}

type freshnessFinding struct {
	Rulepack     string                `json:"rulepack"`
	Path         string                `json:"path"`
	LoadError    string                `json:"load_error,omitempty"`
	ReviewAlert  *monitor.ReviewAlert  `json:"review_alert,omitempty"`
	ReviewError  string                `json:"review_error,omitempty"`
	SourceAlerts []monitor.SourceAlert `json:"source_alerts"`
	SourceErrors []string              `json:"source_errors"`
}

func runFreshness(
	args []string,
	stdout io.Writer,
	stderr io.Writer,
) int {
	fs := flag.NewFlagSet("freshness", flag.ContinueOnError)
	fs.SetOutput(stderr)

	asOf := fs.String(
		"as-of",
		time.Now().UTC().Format(time.DateOnly),
		"Evaluation date (YYYY-MM-DD)",
	)

	live := fs.Bool(
		"live",
		false,
		"Enable live upstream source checks",
	)

	allowedHosts := fs.String(
		"allowed-hosts",
		"",
		"Comma-separated trusted source hosts",
	)

	jsonOut := fs.Bool(
		"json",
		false,
		"Emit JSON report instead of text",
	)

	failOnAlerts := fs.Bool(
		"fail-on-alerts",
		false,
		"Exit non-zero when review or source alerts are detected",
	)

	if err := fs.Parse(args); err != nil {
		if err == flag.ErrHelp {
			return 0
		}
		return 2
	}

	if fs.NArg() != 1 {
		fmt.Fprintln(stderr,
			"usage: rulepack-diff --freshness [options] <rulepacks-dir>")
		return 2
	}

	now, err := time.Parse(time.DateOnly, *asOf)
	if err != nil {
		fmt.Fprintf(stderr, "invalid as-of date: %v\n", err)
		return 2
	}

	var fetcher monitor.DigestFetcher

	if *live {
		var hosts []string

		for _, host := range strings.Split(*allowedHosts, ",") {
			host = strings.TrimSpace(host)
			if host != "" {
				hosts = append(hosts, host)
			}
		}

		if len(hosts) == 0 {
			fmt.Fprintln(stderr,
				"live checks require an explicit host allowlist")
			return 2
		}

		fetcher = monitor.NewFetcher(hosts)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	return checkFreshnessWithOptions(
		ctx,
		fs.Arg(0),
		now,
		fetcher,
		freshnessOptions{
			jsonOut:      *jsonOut,
			failOnAlerts: *failOnAlerts,
		},
		stdout,
		stderr,
	)
}

func checkFreshness(
	ctx context.Context,
	root string,
	now time.Time,
	fetcher monitor.DigestFetcher,
	stdout io.Writer,
	stderr io.Writer,
) int {
	return checkFreshnessWithOptions(
		ctx,
		root,
		now,
		fetcher,
		freshnessOptions{},
		stdout,
		stderr,
	)
}

func checkFreshnessWithOptions(
	ctx context.Context,
	root string,
	now time.Time,
	fetcher monitor.DigestFetcher,
	opts freshnessOptions,
	stdout io.Writer,
	stderr io.Writer,
) int {
	files, err := rpfile.FindRulepacks(root)
	if err != nil {
		msg := fmt.Sprintf("find rulepacks: %v", err)
		fmt.Fprintln(stderr, msg)
		if opts.jsonOut {
			report := freshnessReport{
				Errors: 1,
				Findings: []freshnessFinding{{
					Path:         root,
					LoadError:    msg,
					SourceAlerts: []monitor.SourceAlert{},
					SourceErrors: []string{},
				}},
			}
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			if encErr := enc.Encode(report); encErr != nil {
				fmt.Fprintf(stderr, "encode report: %v\n", encErr)
			}
		}
		return 1
	}

	if len(files) == 0 {
		msg := "no rulepacks found"
		fmt.Fprintln(stderr, msg)
		if opts.jsonOut {
			report := freshnessReport{
				Errors: 1,
				Findings: []freshnessFinding{{
					Path:         root,
					LoadError:    msg,
					SourceAlerts: []monitor.SourceAlert{},
					SourceErrors: []string{},
				}},
			}
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			if encErr := enc.Encode(report); encErr != nil {
				fmt.Fprintf(stderr, "encode report: %v\n", encErr)
			}
		}
		return 1
	}

	sort.Strings(files)

	report := freshnessReport{
		Rulepacks: len(files),
		Findings:  make([]freshnessFinding, 0, len(files)),
	}

	// Batch across rulepacks so repeated URLs share a fetch and a host delay.
	type loaded struct {
		doc *rpfile.Document
		err error
	}
	docs := make([]loaded, len(files))
	var urls []string
	for i, path := range files {
		if ctx.Err() != nil {
			fmt.Fprintln(stderr, ctx.Err())
			return 1
		}
		docs[i].doc, docs[i].err = rpfile.Load(path)
		if fetcher != nil && docs[i].err == nil {
			for _, src := range docs[i].doc.Sources {
				urls = append(urls, src.URL)
			}
		}
	}
	observations := map[string]monitor.Observation{}
	if len(urls) > 0 {
		for _, obs := range monitor.CheckURLs(ctx, fetcher, urls, 4, 250*time.Millisecond) {
			observations[obs.URL] = obs
		}
	}
	if ctx.Err() != nil {
		fmt.Fprintln(stderr, ctx.Err())
		return 1
	}
	for i, path := range files {
		doc, err := docs[i].doc, docs[i].err
		if err != nil {
			fmt.Fprintf(stderr, "load %s: %v\n", path, err)
			report.Findings = append(report.Findings, freshnessFinding{
				Path:         path,
				LoadError:    err.Error(),
				SourceAlerts: []monitor.SourceAlert{},
				SourceErrors: []string{},
			})
			report.Errors++
			continue
		}

		label := fmt.Sprintf(
			"%s@%s",
			doc.Rulepack.ID,
			doc.Rulepack.Version,
		)

		finding := freshnessFinding{
			Rulepack:     label,
			Path:         path,
			SourceAlerts: []monitor.SourceAlert{},
			SourceErrors: []string{},
		}

		deadline := doc.ReviewDeadline()
		if deadline == "" {
			if !opts.jsonOut {
				fmt.Fprintf(
					stdout,
					"REVIEW [%s]: missing deadline\n",
					label,
				)
			}
			finding.ReviewAlert = &monitor.ReviewAlert{
				Status: "missing_deadline",
			}
			report.ReviewAlerts++
		} else {
			alert, err := monitor.CheckReviewDeadline(
				deadline,
				now,
			)

			if err != nil {
				fmt.Fprintf(stderr,
					"REVIEW ERROR [%s]: %v\n",
					label, err)
				finding.ReviewError = err.Error()
				report.Errors++
			} else if alert.NeedsReview() {
				if !opts.jsonOut {
					fmt.Fprintf(
						stdout,
						"REVIEW [%s]: %s review_by=%s days_remaining=%d\n",
						label,
						alert.Status,
						alert.ReviewBy,
						alert.DaysRemaining,
					)
				}
				alertCopy := alert
				finding.ReviewAlert = &alertCopy
				report.ReviewAlerts++
			}
		}

		// Offline checks never make HTTP requests.
		if fetcher != nil {
			for _, source := range doc.Sources {
				rawURL := strings.TrimSpace(source.URL)
				if rawURL == "" {
					err := fmt.Errorf("source URL is required")
					fmt.Fprintf(
						stderr,
						"SOURCE ERROR [%s/%s]: %v\n",
						label,
						source.ID,
						err,
					)
					finding.SourceErrors = append(finding.SourceErrors, fmt.Sprintf("%s (%s): %v", source.ID, source.URL, err))
					report.Errors++
					continue
				}
				obs := observations[rawURL]
				alert, err := monitor.CheckSourceDiff(ctx, observedDigest{obs}, source.URL, source.SnapshotSHA256)
				alert.RedirectInfo = obs.RedirectInfo

				if err != nil {
					fmt.Fprintf(
						stderr,
						"SOURCE ERROR [%s/%s]: %v\n",
						label,
						source.ID,
						err,
					)
					finding.SourceErrors = append(finding.SourceErrors, fmt.Sprintf("%s (%s): %v", source.ID, source.URL, err))
					report.Errors++
					continue
				}

				if alert.NeedsReview() {
					if !opts.jsonOut {
						if err := alert.WriteRedirects(stdout, label+"/"+source.ID); err != nil {
							fmt.Fprintf(stderr, "write redirect details: %v\n", err)
							return 1
						}
						fmt.Fprintf(
							stdout,
							"SOURCE [%s/%s]: %s url=%s previous=%s current=%s\n",
							label,
							source.ID,
							alert.Status,
							alert.URL,
							alert.PreviousDigest,
							alert.CurrentDigest,
						)
					}
					finding.SourceAlerts = append(finding.SourceAlerts, alert)
					report.SourceAlerts++
				}
			}
		}

		report.Findings = append(report.Findings, finding)
	}

	if opts.jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(stderr, "encode report: %v\n", err)
			return 1
		}
	} else {
		fmt.Fprintf(
			stdout,
			"freshness summary: rulepacks=%d review_alerts=%d source_alerts=%d errors=%d\n",
			report.Rulepacks,
			report.ReviewAlerts,
			report.SourceAlerts,
			report.Errors,
		)
	}

	if report.Errors > 0 || (opts.failOnAlerts && (report.ReviewAlerts > 0 || report.SourceAlerts > 0)) {
		return 1
	}

	return 0
}

// observedDigest reuses the monitor's digest validation and comparison without another request.
type observedDigest struct{ monitor.Observation }

func (o observedDigest) FetchDigest(context.Context, string) (string, error) {
	if o.Status != "ok" {
		return "", fmt.Errorf("source check failed: %s", o.Status)
	}
	return o.Digest, nil
}
