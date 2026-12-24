import React, { useMemo, useState } from 'react';
import type {
  ActivityHourPoint,
  ActivityTimelinePoint,
  ActivityWeekdayPoint,
} from '../types.ts';

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatDurationCompact(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  if (s === 0) return '0 мин';
  if (s < 60) return `${s} с`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m} мин`;
  if (m === 0) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

export function formatDurationClock(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${m}:${pad2(sec)}`;
}

export function formatBytesCompact(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} Б`;
  const kb = b / 1024;
  if (kb < 1024) return `${Math.round(kb)} КБ`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} МБ`;
  return `${(mb / 1024).toFixed(2)} ГБ`;
}

function niceAxisMax(rawMax: number): number {
  if (rawMax <= 0) return 4;
  if (rawMax <= 4) return 4;
  const pow = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const scaled = rawMax / pow;
  if (scaled <= 1.2) return 1.2 * pow;
  if (scaled <= 2) return 2 * pow;
  if (scaled <= 2.5) return 2.5 * pow;
  if (scaled <= 4) return 4 * pow;
  if (scaled <= 5) return 5 * pow;
  if (scaled <= 8) return 8 * pow;
  return 10 * pow;
}

export type TimelineMetric = 'sessions' | 'duration';

interface TimelineBarChartProps {
  points: ActivityTimelinePoint[];
  metric: TimelineMetric;
}

export function TimelineBarChart({ points, metric }: TimelineBarChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const values = useMemo(
    () =>
      points.map((p) =>
        metric === 'sessions' ? p.sessions : p.totalDurationSec / 60
      ),
    [points, metric]
  );

  const rawMax = useMemo(() => Math.max(0, ...values), [values]);
  const axisMax = useMemo(() => {
    if (metric === 'sessions') {
      return Math.max(4, Math.ceil(niceAxisMax(rawMax)));
    }
    if (rawMax >= 90) {
      const hours = rawMax / 60;
      const niceHours = Math.max(2, Math.ceil(niceAxisMax(hours)));
      // Keep divisible by 4 when >= 4 so 0/25/50/75/100% ticks stay clean
      const alignedHours = niceHours >= 4 ? Math.ceil(niceHours / 4) * 4 : 2;
      return alignedHours * 60;
    }
    return Math.max(20, Math.ceil(niceAxisMax(rawMax) / 20) * 20);
  }, [rawMax, metric]);

  const hasData = rawMax > 0;
  const yTicks = [0, 0.25, 0.5, 0.75, 1];
  const labelStride = useMemo(() => {
    if (points.length <= 10) return 1;
    if (points.length <= 20) return 2;
    if (points.length <= 35) return 4;
    if (points.length <= 65) return 7;
    if (points.length <= 120) return 14;
    return Math.ceil(points.length / 8);
  }, [points.length]);

  const hovered = hoveredIdx !== null ? points[hoveredIdx] ?? null : null;

  const formatTick = (val: number) => {
    if (metric === 'sessions') return String(Math.round(val));
    if (axisMax >= 120) return `${(val / 60).toFixed(val % 60 === 0 ? 0 : 1)} ч`;
    return `${Math.round(val)} м`;
  };

  if (points.length === 0) {
    return (
      <div className="flex h-60 items-center justify-center text-xs text-slate-500">
        За выбранный период данных нет.
      </div>
    );
  }

  return (
    <div className="relative">
      <div className="flex gap-2.5">
        {/* Y-axis labels */}
        <div className="flex h-52 w-11 shrink-0 flex-col justify-between pb-0.5 text-right font-mono text-[10px] text-slate-400 tabular-nums">
          {[...yTicks].reverse().map((ratio) => (
            <span key={ratio} className="leading-none">
              {formatTick(axisMax * ratio)}
            </span>
          ))}
        </div>

        {/* Plot area */}
        <div className="relative flex-1 min-w-0">
          <div className="relative h-52">
            {/* Horizontal hairline gridlines */}
            {yTicks.map((ratio) => (
              <div
                key={ratio}
                style={{ bottom: `${ratio * 100}%` }}
                className={`pointer-events-none absolute inset-x-0 border-t ${
                  ratio === 0 ? 'border-slate-300' : 'border-slate-100'
                }`}
              />
            ))}

            {/* Bars */}
            <div
              className="relative z-10 flex h-full items-end gap-[2px] sm:gap-[3px]"
              onMouseLeave={() => setHoveredIdx(null)}
            >
              {points.map((pt, idx) => {
                const val = values[idx];
                const totalPct = hasData ? Math.min(100, (val / axisMax) * 100) : 0;
                const isHovered = hoveredIdx === idx;
                const desktopShare =
                  pt.sessions > 0 ? (pt.desktopSessions / pt.sessions) * 100 : 0;
                const webShare =
                  pt.sessions > 0 ? (pt.webSessions / pt.sessions) * 100 : 0;

                return (
                  <div
                    key={pt.bucketKey}
                    className="group relative flex h-full flex-1 min-w-[2px] cursor-pointer items-end justify-center"
                    onMouseEnter={() => setHoveredIdx(idx)}
                  >
                    {/* Hover highlight band */}
                    {isHovered && (
                      <div className="pointer-events-none absolute inset-y-0 inset-x-0 bg-[#e6f1fb]/70" />
                    )}

                    {/* Stacked or solid bar */}
                    {val > 0 && (
                      <div
                        style={{
                          height: `${Math.max(2, totalPct)}%`,
                        }}
                        className={`relative z-10 flex w-full max-w-[34px] flex-col justify-end overflow-hidden rounded-t-[3px] transition-opacity ${
                          hoveredIdx !== null && !isHovered ? 'opacity-55' : 'opacity-100'
                        }`}
                      >
                        {metric === 'sessions' ? (
                          <>
                            {pt.webSessions > 0 && (
                              <div
                                style={{ height: `${webShare}%` }}
                                className="w-full bg-[#5ec2f2]"
                              />
                            )}
                            {pt.desktopSessions > 0 && (
                              <div
                                style={{ height: `${desktopShare}%` }}
                                className="w-full bg-[#0a4c8d]"
                              />
                            )}
                          </>
                        ) : (
                          <div className="h-full w-full bg-[#0052a5]" />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Interactive tooltip */}
            {hovered && hoveredIdx !== null && (
              <div
                style={{
                  left: `${Math.min(
                    84,
                    Math.max(16, ((hoveredIdx + 0.5) / points.length) * 100)
                  )}%`,
                }}
                className="pointer-events-none absolute top-2 z-20 w-52 -translate-x-1/2 rounded-lg border border-slate-200 bg-[#04254a] px-3 py-2.5 text-white shadow-lg"
              >
                <div className="text-[11px] font-semibold text-[#9fd4f5]">
                  {hovered.label}
                </div>
                <div className="mt-1.5 space-y-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-300">Сеансов</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {hovered.sessions}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-300">Длительность</span>
                    <span className="font-mono font-semibold tabular-nums">
                      {formatDurationCompact(hovered.totalDurationSec)}
                    </span>
                  </div>
                  {hovered.sessions > 0 && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-300">Среднее</span>
                      <span className="font-mono tabular-nums text-slate-100">
                        {formatDurationCompact(hovered.avgDurationSec)}
                      </span>
                    </div>
                  )}
                  <div className="mt-1 flex items-center justify-between border-t border-white/15 pt-1 text-[10px] text-slate-300">
                    <span>
                      Десктоп: <strong className="font-mono text-white">{hovered.desktopSessions}</strong>
                    </span>
                    <span>
                      Веб: <strong className="font-mono text-[#5ec2f2]">{hovered.webSessions}</strong>
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Subtle empty overlay when every bucket is 0 */}
            {!hasData && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
                <span className="rounded-md bg-white/90 px-3 py-1 text-xs text-slate-500 border border-slate-200">
                  Сеансов за выбранный период не зафиксировано
                </span>
              </div>
            )}
          </div>

          {/* X-axis tick labels */}
          <div className="mt-2 flex items-center justify-between gap-1 text-[10px] text-slate-400">
            {points.map((pt, idx) => {
              const show =
                idx === 0 ||
                idx === points.length - 1 ||
                (idx % labelStride === 0 && points.length - 1 - idx > labelStride / 2);
              return (
                <div key={pt.bucketKey} className="flex-1 min-w-0 text-center">
                  {show ? (
                    <span className="inline-block truncate max-w-full font-mono tabular-nums">
                      {pt.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

export interface RankedBarItem {
  key: string;
  title: string;
  subtitle?: string;
  value: number;
  primaryLabel: string;
  secondaryLabel: string;
  active?: boolean;
}

interface RankedBarListProps {
  items: RankedBarItem[];
  emptyText: string;
  onSelect?: (key: string) => void;
  barColorClass?: string;
}

export function RankedBarList({
  items,
  emptyText,
  onSelect,
  barColorClass = 'bg-[#0a4c8d]',
}: RankedBarListProps) {
  const maxVal = useMemo(() => Math.max(0, ...items.map((i) => i.value)), [items]);

  if (items.length === 0) {
    return (
      <div className="flex h-44 items-center justify-center px-4 text-center text-xs text-slate-500">
        {emptyText}
      </div>
    );
  }

  return (
    <div className="divide-y divide-slate-100">
      {items.map((item) => {
        const pct = maxVal > 0 ? Math.max(3, (item.value / maxVal) * 100) : 0;
        const clickable = Boolean(onSelect);
        return (
          <button
            key={item.key}
            type="button"
            disabled={!clickable}
            onClick={() => onSelect?.(item.key)}
            className={`w-full px-5 py-3 text-left transition-colors ${
              clickable ? 'cursor-pointer hover:bg-slate-50' : 'cursor-default'
            } ${item.active ? 'bg-[#edf5fd]' : ''}`}
          >
            <div className="flex items-baseline justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-slate-900">
                  {item.title}
                </div>
                {item.subtitle && (
                  <div className="truncate font-mono text-[11px] text-slate-500">
                    {item.subtitle}
                  </div>
                )}
              </div>
              <div className="shrink-0 text-right">
                <div className="font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                  {item.primaryLabel}
                </div>
                <div className="font-mono text-[10.5px] text-slate-500 tabular-nums whitespace-nowrap">
                  {item.secondaryLabel}
                </div>
              </div>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                style={{ width: `${item.value > 0 ? pct : 0}%` }}
                className={`h-full rounded-full ${item.active ? 'bg-[#0052a5]' : barColorClass}`}
              />
            </div>
          </button>
        );
      })}
    </div>
  );
}

interface WeekdayBarChartProps {
  items: ActivityWeekdayPoint[];
  metric: TimelineMetric;
}

export function WeekdayBarChart({ items, metric }: WeekdayBarChartProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const maxVal = useMemo(
    () =>
      Math.max(
        0,
        ...items.map((d) => (metric === 'sessions' ? d.sessions : d.totalDurationSec))
      ),
    [items, metric]
  );

  return (
    <div className="grid grid-cols-7 gap-2 pt-2">
      {items.map((d) => {
        const val = metric === 'sessions' ? d.sessions : d.totalDurationSec;
        const pct = maxVal > 0 ? Math.max(val > 0 ? 6 : 0, (val / maxVal) * 100) : 0;
        const isWeekend = d.weekday >= 5;
        const isHovered = hovered === d.weekday;
        return (
          <div
            key={d.weekday}
            onMouseEnter={() => setHovered(d.weekday)}
            onMouseLeave={() => setHovered(null)}
            className="flex flex-col items-center"
          >
            <div className="mb-1.5 h-4 font-mono text-[10px] text-slate-500 tabular-nums whitespace-nowrap">
              {val > 0
                ? metric === 'sessions'
                  ? d.sessions
                  : d.totalDurationSec >= 3600
                    ? `${(d.totalDurationSec / 3600).toFixed(1)}ч`
                    : `${Math.round(d.totalDurationSec / 60)}м`
                : ''}
            </div>
            <div className="relative flex h-28 w-full items-end justify-center rounded-md bg-slate-50">
              {val > 0 && (
                <div
                  style={{ height: `${pct}%` }}
                  className={`w-full max-w-[32px] rounded-t-[3px] transition-colors ${
                    isHovered
                      ? 'bg-[#0052a5]'
                      : isWeekend
                        ? 'bg-[#5ec2f2]'
                        : 'bg-[#0a4c8d]'
                  }`}
                />
              )}
              {isHovered && (
                <div className="pointer-events-none absolute -top-11 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md bg-[#04254a] px-2 py-1 font-mono text-[10px] text-white shadow">
                  {d.sessions} сеанс. · {formatDurationCompact(d.totalDurationSec)}
                </div>
              )}
            </div>
            <span
              className={`mt-2 text-[11px] font-medium ${
                isWeekend ? 'text-slate-400' : 'text-slate-600'
              }`}
            >
              {d.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface HourlyStripChartProps {
  items: ActivityHourPoint[];
  peakHour: number | null;
}

export function HourlyStripChart({ items, peakHour }: HourlyStripChartProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const maxVal = useMemo(() => Math.max(0, ...items.map((h) => h.sessions)), [items]);

  return (
    <div>
      <div className="relative flex h-28 items-end gap-[3px] pt-2">
        {items.map((h) => {
          const pct = maxVal > 0 ? Math.max(h.sessions > 0 ? 8 : 0, (h.sessions / maxVal) * 100) : 0;
          const isPeak = peakHour !== null && h.hour === peakHour && h.sessions > 0;
          const isHovered = hovered === h.hour;
          return (
            <div
              key={h.hour}
              onMouseEnter={() => setHovered(h.hour)}
              onMouseLeave={() => setHovered(null)}
              className="relative flex h-full flex-1 cursor-pointer items-end"
            >
              <div
                style={{ height: h.sessions > 0 ? `${pct}%` : '2px' }}
                className={`w-full rounded-t-[2px] transition-colors ${
                  h.sessions === 0
                    ? 'bg-slate-100'
                    : isHovered
                      ? 'bg-[#04254a]'
                      : isPeak
                        ? 'bg-[#0052a5]'
                        : 'bg-[#7dbce8]'
                }`}
              />
              {isHovered && (
                <div
                  style={{
                    left: h.hour < 4 ? '0%' : h.hour > 19 ? '100%' : '50%',
                    transform:
                      h.hour < 4
                        ? 'translateX(0%)'
                        : h.hour > 19
                          ? 'translateX(-100%)'
                          : 'translateX(-50%)',
                  }}
                  className="pointer-events-none absolute -top-9 z-20 whitespace-nowrap rounded-md bg-[#04254a] px-2 py-1 font-mono text-[10px] text-white shadow"
                >
                  {pad2(h.hour)}:00 · {h.sessions} сеанс. · {formatDurationCompact(h.totalDurationSec)}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
        <span>00</span>
        <span>06</span>
        <span>12</span>
        <span>18</span>
        <span>23</span>
      </div>
    </div>
  );
}

interface SplitShareBarProps {
  title: string;
  leftLabel: string;
  leftCount: number;
  leftDurationSec: number;
  rightLabel: string;
  rightCount: number;
  rightDurationSec: number;
}

export function SplitShareBar({
  title,
  leftLabel,
  leftCount,
  leftDurationSec,
  rightLabel,
  rightCount,
  rightDurationSec,
}: SplitShareBarProps) {
  const total = leftCount + rightCount;
  const leftPct = total > 0 ? Math.round((leftCount / total) * 100) : 0;
  const rightPct = total > 0 ? 100 - leftPct : 0;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-slate-700">{title}</span>
        <span className="font-mono text-[11px] text-slate-500 tabular-nums">
          {total > 0 ? `${leftPct}% / ${rightPct}%` : '—'}
        </span>
      </div>
      <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
        {total > 0 && (
          <>
            <div style={{ width: `${leftPct}%` }} className="h-full bg-[#0a4c8d]" />
            <div style={{ width: `${rightPct}%` }} className="h-full bg-[#5ec2f2]" />
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-xs bg-[#0a4c8d]" />
          <span>{leftLabel}:</span>
          <strong className="font-mono text-slate-900 tabular-nums">{leftCount}</strong>
          <span className="font-mono text-slate-400 tabular-nums">
            ({formatDurationCompact(leftDurationSec)})
          </span>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-2 w-2 rounded-xs bg-[#5ec2f2]" />
          <span>{rightLabel}:</span>
          <strong className="font-mono text-slate-900 tabular-nums">{rightCount}</strong>
          <span className="font-mono text-slate-400 tabular-nums">
            ({formatDurationCompact(rightDurationSec)})
          </span>
        </span>
      </div>
    </div>
  );
}
