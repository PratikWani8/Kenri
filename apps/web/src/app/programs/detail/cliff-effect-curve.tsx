"use client";

import { useState } from "react";
import { useI18n } from "../../locale-provider";
import {
  describeCliffCurve,
  formatSensitivityValue,
  type CliffCurve,
} from "../../../lib/what-if-sensitivity";
import type { WasmDecision } from "../../../lib/wasm-engine";

function formatTemplate(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

const OUTCOME_LEVEL: Record<WasmDecision["outcome"], number> = {
  eligible: 18,
  needs_info: 40,
  not_in_force: 52,
  ineligible: 68,
};

const OUTCOME_COLOR: Record<WasmDecision["outcome"], string> = {
  eligible: "#2f5d32",
  needs_info: "#7a4a12",
  not_in_force: "#523665",
  ineligible: "#7a3040",
};

const SVG_WIDTH = 360;
const SVG_HEIGHT = 86;
const PAD_X = 20;
const PLOT_WIDTH = SVG_WIDTH - PAD_X * 2;

function xForIndex(index: number, count: number): number {
  if (count <= 1) return SVG_WIDTH / 2;
  return PAD_X + (index / (count - 1)) * PLOT_WIDTH;
}

export function CliffEffectCurve({
  curve,
  currency,
  currentValue,
  outcomeLabel,
  onSelectValue,
}: {
  curve: CliffCurve;
  currency?: string;
  currentValue?: number | string | boolean;
  outcomeLabel: (outcome: WasmDecision["outcome"]) => string;
  onSelectValue?: (value: number | string) => void;
}) {
  const { t } = useI18n();
  const [selectedCliff, setSelectedCliff] = useState<number | null>(null);

  if (curve.points.length === 0) return null;

  const summary = describeCliffCurve(curve, currency, outcomeLabel);
  const fmt = (value: number | string) => formatSensitivityValue(value, curve.type, currency);
  const pointCount = curve.points.length;

  const stepSegments: Array<{ x1: number; y1: number; x2: number; y2: number; outcome: WasmDecision["outcome"]; isCliff: boolean }> = [];
  for (let i = 0; i < pointCount - 1; i++) {
    const curr = curve.points[i];
    const next = curve.points[i + 1];
    const x1 = xForIndex(i, pointCount);
    const x2 = xForIndex(i + 1, pointCount);
    const y1 = OUTCOME_LEVEL[curr.outcome];
    const y2 = OUTCOME_LEVEL[next.outcome];
    stepSegments.push({ x1, y1, x2, y2: y1, outcome: curr.outcome, isCliff: false });
    if (y1 !== y2) {
      stepSegments.push({ x1: x2, y1, x2, y2, outcome: next.outcome, isCliff: true });
    }
  }

  const cliffIndexByTo = new Map<string, number>();
  curve.cliffs.forEach((cliff, idx) => {
    cliffIndexByTo.set(`${String(cliff.fromValue)}->${String(cliff.toValue)}`, idx);
  });

  const activeCliff = selectedCliff !== null ? curve.cliffs[selectedCliff] : undefined;
  const firstValue = fmt(curve.points[0].value);
  const lastValue = fmt(curve.points[pointCount - 1].value);
  const firstOutcome = outcomeLabel(curve.points[0].outcome);
  const lastOutcome = outcomeLabel(curve.points[pointCount - 1].outcome);
  const srSummary = summary.cliffCount === 0
    ? formatTemplate(t("cliff.summary_flat"), {
      label: curve.label,
      from: firstValue,
      to: lastValue,
      outcome: firstOutcome,
    })
    : formatTemplate(t("cliff.summary_transitions"), {
      label: curve.label,
      from: firstValue,
      fromOutcome: firstOutcome,
      to: lastValue,
      toOutcome: lastOutcome,
      count: summary.cliffCount,
    });

  return (
    <figure className="cliff-curve" aria-label={formatTemplate(t("cliff.curve_aria"), { label: curve.label })}>
      <figcaption className="sr-only">{srSummary}</figcaption>
      <div className="cliff-curve-header">
        <span className="cliff-curve-title">{formatTemplate(t("cliff.timeline_title"), { label: curve.label })}</span>
        <span className="muted cliff-curve-meta">
          {formatTemplate(summary.cliffCount === 1 ? t("cliff.count_one") : t("cliff.count_many"), { count: summary.cliffCount })}
        </span>
      </div>

      <svg
        className="cliff-curve-svg"
        viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
        role="img"
        aria-hidden="true"
        focusable="false"
      >
        <line x1={PAD_X} y1={18} x2={SVG_WIDTH - PAD_X} y2={18} className="cliff-gridline" />
        <line x1={PAD_X} y1={40} x2={SVG_WIDTH - PAD_X} y2={40} className="cliff-gridline" />
        <line x1={PAD_X} y1={68} x2={SVG_WIDTH - PAD_X} y2={68} className="cliff-gridline" />

        {pointCount === 1 && (
          <line
            x1={PAD_X}
            y1={OUTCOME_LEVEL[curve.points[0].outcome]}
            x2={SVG_WIDTH - PAD_X}
            y2={OUTCOME_LEVEL[curve.points[0].outcome]}
            stroke={OUTCOME_COLOR[curve.points[0].outcome]}
            strokeWidth={3}
          />
        )}

        {stepSegments.map((seg, idx) => (
          <line
            key={idx}
            x1={seg.x1}
            y1={seg.y1}
            x2={seg.x2}
            y2={seg.y2}
            stroke={OUTCOME_COLOR[seg.outcome]}
            strokeWidth={seg.isCliff ? 2 : 3}
            strokeDasharray={seg.isCliff ? "3 2" : undefined}
          />
        ))}

        {curve.points.map((point, idx) => {
          const cx = xForIndex(idx, pointCount);
          const cy = OUTCOME_LEVEL[point.outcome];
          const isCurrent = currentValue !== undefined && String(point.value) === String(currentValue);
          const prev = idx > 0 ? curve.points[idx - 1] : undefined;
          const cliffKey = prev ? `${String(prev.value)}->${String(point.value)}` : "";
          const isCliffPoint = cliffIndexByTo.has(cliffKey);
          const cliffIdx = cliffIndexByTo.get(cliffKey);
          const isSelected = cliffIdx !== undefined && cliffIdx === selectedCliff;
          return (
            <circle
              key={`${String(point.value)}-${idx}`}
              cx={cx}
              cy={cy}
              r={isSelected ? 6 : isCurrent || isCliffPoint ? 5 : 3.5}
              fill={isCurrent ? "#fffdfa" : OUTCOME_COLOR[point.outcome]}
              stroke={OUTCOME_COLOR[point.outcome]}
              strokeWidth={isCurrent || isSelected ? 2.5 : 1.5}
            />
          );
        })}
      </svg>

      <div className="cliff-curve-axis muted" aria-hidden="true">
        <span>{firstValue}</span>
        <span>{lastValue}</span>
      </div>

      {curve.cliffs.length > 0 && (
        <div className="cliff-markers-wrap">
          <ol className="cliff-markers" aria-label={formatTemplate(t("cliff.markers_aria"), { label: curve.label })}>
            {curve.cliffs.map((cliff, idx) => {
              const isSelected = selectedCliff === idx;
              const label = formatTemplate(t("cliff.marker_aria"), {
                from: fmt(cliff.fromValue),
                fromOutcome: outcomeLabel(cliff.fromOutcome),
                to: fmt(cliff.toValue),
                toOutcome: outcomeLabel(cliff.toOutcome),
              });
              return (
                <li key={`${String(cliff.fromValue)}-${String(cliff.toValue)}`}>
                  <button
                    type="button"
                    className="cliff-marker"
                    aria-pressed={isSelected}
                    aria-label={label}
                    onClick={() => setSelectedCliff(isSelected ? null : idx)}
                  >
                    {fmt(cliff.fromValue)} → {fmt(cliff.toValue)}
                  </button>
                </li>
              );
            })}
          </ol>
          {activeCliff && (
            <div className="cliff-marker-detail" role="status">
              <span>
                {formatTemplate(t("cliff.detail"), {
                  from: fmt(activeCliff.fromValue),
                  fromOutcome: outcomeLabel(activeCliff.fromOutcome),
                  to: fmt(activeCliff.toValue),
                  toOutcome: outcomeLabel(activeCliff.toOutcome),
                })}
              </span>
              {onSelectValue && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => onSelectValue(activeCliff.toValue)}
                >
                  {formatTemplate(t("cliff.try_value"), { value: fmt(activeCliff.toValue) })}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </figure>
  );
}
