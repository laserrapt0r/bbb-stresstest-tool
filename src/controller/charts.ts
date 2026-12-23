import type { Language } from '../shared/i18n.js';
import { tr } from '../shared/i18n.js';
import type { TimelinePoint } from '../shared/evaluate.js';
import { formatNumber, growsMeetings, loadKey, loadOf, metricName, metricsOf, utilization, type Metric } from './insights.js';
import type { RunRecord, StepRecord } from './runner.js';

export const esc = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

type Verdict = StepRecord['verdict'];

export interface ChartPoint {
  x: number;
  y: number | null;
  verdict: Verdict;
}

export interface ChartSeries {
  label: string;
  points: ChartPoint[];
}

export interface Chart {
  title: string;
  unit: string;
  /** What the x axis counts. */
  xLabel: string;
  limit: number | null;
  series: ChartSeries[];
}

const WIDTH = 360;
const HEIGHT = 196;
const MARGIN = { left: 44, right: 14, top: 14, bottom: 26 };
/** Shapes carry identity next to the color, also in print and for color-blind readers. */
const MAX_SERIES = 8;
const MIN_TICK_GAP = 40;

/** About four intervals with round tick values. */
export function niceScale(value: number): { max: number; step: number } {
  if (value <= 0) return { max: 1, step: 0.25 };
  const rough = value / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = ([1, 2, 2.5, 5, 10].find((n) => rough <= n * magnitude) ?? 10) * magnitude;
  return { max: Math.ceil(value / step - 1e-9) * step, step };
}

const number = formatNumber;

/** The margin has room for about six characters. */
const axisNumber = (value: number, language: Language) =>
  value === 0 || (value >= 0.001 && value < 100_000) ? number(value, language) : new Intl.NumberFormat(language === 'de' ? 'de-DE' : 'en-GB', { notation: 'scientific', maximumFractionDigits: 2 }).format(value);

function gridLines(scale: { max: number; step: number }, py: (y: number) => number, language: Language): string {
  return Array.from({ length: Math.round(scale.max / scale.step) + 1 }, (_, i) => i * scale.step).map((tick) => {
    const y = py(tick);
    return `<line class="grid" x1="${MARGIN.left}" x2="${WIDTH - MARGIN.right}" y1="${y}" y2="${y}"/><text class="tick" x="${MARGIN.left - 6}" y="${y + 3.5}" text-anchor="end">${esc(axisNumber(tick, language))}</text>`;
  }).join('');
}

function limitLine(limit: number | null, py: (y: number) => number, language: Language): string {
  if (limit === null) return '';
  const y = py(limit);
  return `<line class="limit" x1="${MARGIN.left}" x2="${WIDTH - MARGIN.right}" y1="${y}" y2="${y}"/><text class="limit-label" x="${MARGIN.left + 4}" y="${y - 4}">${esc(tr(language, 'report.limit'))} ${esc(number(limit, language))}</text>`;
}

function marker(shape: number, x: number, y: number, extra: string): string {
  const s = 4.5;
  switch (shape % 4) {
    case 1:
      return `<rect x="${x - s + 0.5}" y="${y - s + 0.5}" width="${2 * s - 1}" height="${2 * s - 1}" rx="1" ${extra}/>`;
    case 2:
      return `<path d="M${x} ${y - s - 1}L${x + s + 1} ${y}L${x} ${y + s + 1}L${x - s - 1} ${y}Z" ${extra}/>`;
    case 3:
      return `<path d="M${x} ${y - s - 1}L${x + s + 1} ${y + s}L${x - s - 1} ${y + s}Z" ${extra}/>`;
    default:
      return `<circle cx="${x}" cy="${y}" r="${s}" ${extra}/>`;
  }
}

/** Static SVG. charts.js adds crosshair and tooltip on top, so reports also work when printed. */
export function renderChart(chart: Chart, language: Language): string {
  const xs = [...new Set(chart.series.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
  const values = chart.series.flatMap((s) => s.points.flatMap((p) => (p.y === null ? [] : [p.y])));
  if (xs.length < 2 || values.length === 0) return '';

  const plotW = WIDTH - MARGIN.left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const [minX, maxX] = [xs[0] ?? 0, xs.at(-1) ?? 1];
  const scale = niceScale(Math.max(...values, chart.limit ?? 0));
  const yMax = scale.max;
  const px = (x: number) => Math.round((MARGIN.left + ((x - minX) / (maxX - minX || 1)) * plotW) * 10) / 10;
  // Only a Prometheus rule can be negative. Its point stays on the axis, the tooltip has the value.
  const py = (y: number) => Math.round((MARGIN.top + plotH - (Math.max(0, y) / yMax) * plotH) * 10) / 10;

  // From right to left: the highest load always gets its label, and the last step can be a short one.
  const labeled = xs.reduceRight<number[]>((list, x) => (list[0] === undefined || px(list[0]) - px(x) >= MIN_TICK_GAP ? [x, ...list] : list), []);
  const xTicks = labeled
    .map((x) => `<text class="tick" x="${px(x)}" y="${HEIGHT - 8}" text-anchor="middle">${x}</text>`);

  const lines = chart.series.map((series, index) => {
    const slot = (index % MAX_SERIES) + 1;
    const segments: string[][] = [[]];
    const marks: string[] = [];
    for (const point of series.points) {
      if (point.y === null) {
        segments.push([]);
        continue;
      }
      const [x, y] = [px(point.x), py(point.y)];
      segments.at(-1)?.push(`${x} ${y}`);
      if (point.verdict !== 'pass') marks.push(`<circle class="ring ring-${point.verdict}" cx="${x}" cy="${y}" r="8"/>`);
      marks.push(marker(index, x, y, `class="dot s${slot}"`));
    }
    const paths = segments
      .filter((s) => s.length > 1)
      .map((s) => `<path class="line s${slot}" d="M${s.join('L')}"/>`);
    return paths.join('') + marks.join('');
  });

  // With one run, the last value stands next to its point. More labels would only hide the lines.
  const final = chart.series.length === 1 ? chart.series[0]?.points.filter((p) => p.y !== null).at(-1) : undefined;
  // At the left edge, the axis numbers are in the way.
  const right = final !== undefined && px(final.x) - MARGIN.left < 40;
  const endLabel = final ? `<text class="end-label" x="${px(final.x) + (right ? 11 : -11)}" y="${Math.max(11, py(final.y ?? 0) + 4)}" text-anchor="${right ? 'start' : 'end'}">${esc(number(final.y ?? 0, language))}</text>` : '';

  const readout = {
    xs: xs.map(px),
    rows: xs.map((x) => ({
      x,
      series: chart.series.flatMap((series, index) => {
        const point = series.points.find((p) => p.x === x);
        if (!point || point.y === null) return [];
        const value = `${number(point.y, language)}${chart.unit ? ` ${chart.unit}` : ''}`;
        return [{
          slot: (index % MAX_SERIES) + 1,
          label: series.label,
          value,
          ...(point.verdict === 'pass' ? {} : { verdict: tr(language, `verdict.${point.verdict}`) }),
        }];
      }),
    })),
    top: MARGIN.top,
    bottom: HEIGHT - MARGIN.bottom,
    xLabel: chart.xLabel,
  };

  return `<figure class="chart"><figcaption>${esc(chart.title)}${chart.unit ? ` <span>${esc(chart.unit)}</span>` : ''}</figcaption>
<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" tabindex="0" aria-label="${esc(chart.title)}" data-chart="${esc(JSON.stringify(readout))}">
${gridLines(scale, py, language)}${xTicks.join('')}${limitLine(chart.limit, py, language)}${lines.join('')}${endLabel}<line class="crosshair" y1="${MARGIN.top}" y2="${HEIGHT - MARGIN.bottom}" x1="0" x2="0"/></svg></figure>`;
}

/** Compared runs can have different limits. A line is only true if all of them agree. */
function sharedLimit(runs: RunRecord[], limit: (r: RunRecord) => number): number | null {
  const [first, ...others] = runs.map(limit);
  return first !== undefined && Number.isFinite(first) && others.every((l) => l === first) ? first : null;
}

export function runLabel(run: RunRecord, language: Language): string {
  const time = new Date(run.createdAt).toLocaleString(language === 'de' ? 'de-DE' : 'en-GB', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'UTC',
  });
  return `${scenarioName(run, language)} (${time} UTC)`;
}

export const scenarioName = (run: RunRecord, language: Language) =>
  run.kind === 'selftest' ? tr(language, 'selftest.name') : (language === 'en' ? run.scenario.nameEn : undefined) ?? run.scenario.name;

interface RatedChart extends Chart {
  /** Highest share of the limit in any step. */
  used: number;
}

/** A failed step marks only the measures that broke their limit. An invalid step voids all of them. */
function verdictFor(step: StepRecord, metric: Metric, run: RunRecord): Verdict {
  if (step.verdict !== 'fail') return step.verdict;
  return (utilization(metric.value(step), metric.limit(run)) ?? 0) > 1 ? 'fail' : 'pass';
}

/** Only the total of users fits both kinds of load. */
function sharedAxis(runs: RunRecord[]): 'load' | 'total' {
  return runs.every((r) => growsMeetings(r) === growsMeetings(runs[0]!)) ? 'load' : 'total';
}

export function buildCharts(runs: RunRecord[], language: Language): RatedChart[] {
  const metrics = new Map(runs.flatMap((r) => metricsOf(r).map((m) => [m.key, m] as const)));
  const axis = sharedAxis(runs);
  return [...metrics.values()].map((metric) => ({
    title: metricName(metric, language),
    unit: metric.unit,
    xLabel: tr(language, axis === 'total' ? 'report.totalUsers' : loadKey(runs[0]!, 'report.usersPerMeeting')),
    // A rule that only some runs have gives no limit for the others.
    limit: sharedLimit(runs, (r) => metricsOf(r).find((m) => m.key === metric.key)?.limit(r) ?? NaN),
    used: Math.max(0, ...runs.flatMap((r) => r.steps.map((s) => utilization(metric.value(s), metric.limit(r)) ?? 0))),
    series: runs.map((run) => ({
      label: runLabel(run, language),
      points: run.steps.map((s) => ({ x: axis === 'total' ? s.totalUsers : loadOf(run, s), y: metric.value(s), verdict: verdictFor(s, metric, run) })),
    })),
  }));
}

function legend(runs: RunRecord[], language: Language): string {
  const items =
    runs.length < 2
      ? ''
      : runs
          .map((run, index) => {
            const slot = (index % MAX_SERIES) + 1;
            return `<span class="key"><svg width="26" height="14" aria-hidden="true"><line class="line s${slot}" x1="1" x2="25" y1="7" y2="7"/>${marker(index, 13, 7, `class="dot s${slot}"`)}</svg>${esc(runLabel(run, language))}</span>`;
          })
          .join('');
  // A step can fail without a measured value over its limit. Then no chart has a ring to explain.
  const usesVerdict = (verdict: Verdict) => runs.some((r) => r.steps.some((s) => metricsOf(r).some((m) => m.value(s) !== null && verdictFor(s, m, r) === verdict)));
  const status = (['fail', 'invalid'] as const)
    .filter(usesVerdict)
    .map(
      (verdict) =>
        `<span class="key"><svg width="20" height="20" aria-hidden="true"><circle class="ring ring-${verdict}" cx="10" cy="10" r="7"/></svg>${esc(tr(language, `verdict.long.${verdict}`))}</span>`,
    )
    .join('');
  return `<div class="legend">${items}${status}<span class="key muted">${esc(tr(language, sharedAxis(runs) === 'total' ? 'report.axisNote.total' : loadKey(runs[0]!, 'report.axisNote')))}</span></div>`;
}

const MIN_CHARTS = 3;
const MAX_CHARTS = 6;
const NOTABLE = 0.5;

/** Small multiples, the most critical measure first. The rest is folded away. */
export function renderChartGrid(runs: RunRecord[], language: Language): string {
  const charts = buildCharts(runs, language)
    .sort((a, b) => b.used - a.used)
    .map((c) => ({ notable: c.used >= NOTABLE, html: renderChart(c, language) }))
    .filter((c) => c.html);
  if (charts.length === 0) return `<p class="muted">${esc(tr(language, 'report.noCharts'))}</p>`;
  const main = charts.filter((c, i) => i < MIN_CHARTS || (c.notable && i < MAX_CHARTS));
  const rest = charts.slice(main.length);
  const grid = (list: typeof charts) => `<div class="chart-grid">${list.map((c) => c.html).join('')}</div>`;
  return `${legend(runs, language)}${grid(main)}${rest.length ? `<details class="more"><summary>${esc(tr(language, 'report.moreCharts', { count: rest.length }))}</summary>${grid(rest)}</details>` : ''}`;
}

const TIME_CHARTS: { key: string; unit: string; value: (p: TimelinePoint) => number | null; limit: (r: RunRecord) => number | null }[] = [
  { key: 'report.bots', unit: '', value: (p) => p.bots, limit: () => null },
  { key: 'slo.audioLoss', unit: '%', value: (p) => p.audioLossPct, limit: (r) => r.scenario.slo.maxAudioLossPct },
  { key: 'slo.videoLoss', unit: '%', value: (p) => p.videoLossPct, limit: (r) => r.scenario.slo.maxVideoLossPct },
  { key: 'slo.freezes', unit: '', value: (p) => p.freezesPerMinute, limit: (r) => r.scenario.slo.maxFreezesPerMinute },
  { key: 'slo.rtt', unit: 'ms', value: (p) => p.rttP95Ms, limit: (r) => r.scenario.slo.maxRttMs },
  { key: 'report.botCpu', unit: '%', value: (p) => p.botCpuP95Pct, limit: (r) => r.scenario.slo.maxBotCpuPct },
];

/** A value between two gaps has no line. */
const lonePoint = (at: string) => `<circle class="dot s1" cx="${at.split(' ')[0]}" cy="${at.split(' ')[1]}" r="3"/>`;

/** Shows whether a value drifts, jumps with each step or only had a single peak. */
export function renderTimeline(run: RunRecord, language: Language): string {
  const points = run.timeline ?? [];
  if (points.length < 3) return '';
  const start = new Date(run.createdAt).getTime();
  const minutes = (at: string) => (new Date(at).getTime() - start) / 60_000;
  const bands = run.steps.flatMap((s) => (s.measuredFrom && s.measuredTo ? [[minutes(s.measuredFrom), minutes(s.measuredTo)] as const] : []));
  const [minX, maxX] = [points[0]!.t / 60, points.at(-1)!.t / 60];
  const plotW = WIDTH - MARGIN.left - MARGIN.right;
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const px = (x: number) => Math.round((MARGIN.left + ((Math.min(maxX, Math.max(minX, x)) - minX) / (maxX - minX || 1)) * plotW) * 10) / 10;
  const xStep = niceScale(maxX - minX).step;
  const figures = TIME_CHARTS.map((c) => {
    const values = points.map(c.value);
    const known = values.filter((v): v is number => v !== null);
    if (known.length < 2) return '';
    const limit = c.limit(run);
    const scale = niceScale(Math.max(...known, limit ?? 0));
    const py = (y: number) => Math.round((MARGIN.top + plotH - (y / scale.max) * plotH) * 10) / 10;
    const segments: string[][] = [[]];
    points.forEach((p, i) => {
      const value = values[i];
      if (value === null || value === undefined) segments.push([]);
      else segments.at(-1)!.push(`${px(p.t / 60)} ${py(value)}`);
    });
    const title = metricName({ key: c.key, unit: c.unit }, language);
    const shown = points.flatMap((p, i) => (values[i] === null || values[i] === undefined ? [] : [{ p, value: values[i] as number }]));
    const readout = {
      xs: shown.map(({ p }) => px(p.t / 60)),
      rows: shown.map(({ p, value }) => ({
        x: formatNumber(Math.round((p.t / 60) * 10) / 10, language),
        series: [{ slot: 1, label: title, value: `${formatNumber(value, language)}${c.unit ? ` ${c.unit}` : ''}` }],
      })),
      xLabel: tr(language, 'report.minutes'),
    };
    const xTicks = Array.from({ length: Math.floor(maxX / xStep) + 1 }, (_, i) => i * xStep).filter((x) => x >= minX - 1e-9);
    return `<figure class="chart"><figcaption>${esc(title)}${c.unit ? ` <span>${esc(c.unit)}</span>` : ''}</figcaption>
<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" tabindex="0" aria-label="${esc(title)}" data-chart="${esc(JSON.stringify(readout))}">
${bands.map(([from, to]) => `<rect class="band" x="${px(from)}" y="${MARGIN.top}" width="${Math.max(1, px(to) - px(from))}" height="${plotH}"/>`).join('')}${gridLines(scale, py, language)}${xTicks.map((x) => `<text class="tick" x="${px(x)}" y="${HEIGHT - 8}" text-anchor="middle">${esc(formatNumber(x, language))}</text>`).join('')}${limitLine(limit, py, language)}${segments.filter((s) => s.length > 0).map((s) => (s.length > 1 ? `<path class="line s1" d="M${s.join('L')}"/>` : lonePoint(s[0]!))).join('')}<line class="crosshair" y1="${MARGIN.top}" y2="${HEIGHT - MARGIN.bottom}" x1="0" x2="0"/></svg></figure>`;
  }).filter(Boolean);
  return `<p class="muted">${esc(tr(language, 'report.timelineNote'))}</p><div class="chart-grid">${figures.join('')}</div>`;
}
