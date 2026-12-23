import type { Language } from '../shared/i18n.js';
import { tr } from '../shared/i18n.js';
import { shownQuality } from '../shared/evaluate.js';
import type { RunRecord, StepRecord } from './runner.js';

/** What grows from step to step: the users per meeting or the number of meetings. */
export const growsMeetings = (run: RunRecord): boolean => run.scenario.load.mode === 'meetings';
export const loadOf = (run: RunRecord, step: StepRecord): number => (growsMeetings(run) ? step.meetings ?? run.scenario.meetings : step.usersPerMeeting);
export const stableLoad = (run: RunRecord): number | undefined => (growsMeetings(run) ? run.capacityMeetings : run.capacityUsers);
/** Some texts exist twice, once for each kind of load. */
export const loadKey = (run: RunRecord, key: string): string => (growsMeetings(run) ? `${key}.meetings` : key);

export interface Metric {
  /** i18n key, or the plain name of a Prometheus rule. */
  key: string;
  unit: string;
  value: (s: StepRecord) => number | null;
  limit: (r: RunRecord) => number;
  /** A violated limit of the load generator voids the step instead of failing it. */
  generator?: boolean;
}

export const METRICS: Metric[] = [
  { key: 'slo.audioLoss', unit: '%', value: (s) => shownQuality(s).audioLossPct, limit: (r) => r.scenario.slo.maxAudioLossPct },
  { key: 'slo.videoLoss', unit: '%', value: (s) => shownQuality(s).videoLossPct, limit: (r) => r.scenario.slo.maxVideoLossPct },
  { key: 'slo.freezes', unit: '', value: (s) => shownQuality(s).freezesPerMinute, limit: (r) => r.scenario.slo.maxFreezesPerMinute },
  { key: 'slo.jitter', unit: 'ms', value: (s) => s.jitterP95Ms, limit: (r) => r.scenario.slo.maxJitterMs },
  { key: 'slo.rtt', unit: 'ms', value: (s) => s.rttP95Ms, limit: (r) => r.scenario.slo.maxRttMs },
  { key: 'slo.joinP95', unit: 's', value: (s) => s.joinP95Seconds, limit: (r) => r.scenario.slo.maxJoinP95Seconds },
  { key: 'slo.joinFailure', unit: '%', value: (s) => s.joinFailurePct, limit: (r) => r.scenario.slo.maxJoinFailurePct },
  { key: 'slo.noMedia', unit: '%', value: (s) => shownQuality(s).noMediaPct, limit: (r) => r.scenario.slo.maxNoMediaPct ?? 2 },
  { key: 'slo.affected', unit: '%', value: (s) => shownQuality(s).affectedPct, limit: (r) => r.scenario.slo.maxAffectedPct ?? 5 },
  { key: 'report.botCpu', unit: '%', value: (s) => s.botCpuP95Pct, limit: (r) => r.scenario.slo.maxBotCpuPct, generator: true },
  { key: 'report.botThrottled', unit: '%', value: (s) => s.botThrottledP95Pct, limit: (r) => r.scenario.slo.maxBotThrottledPct, generator: true },
];

/** The fixed metrics plus the Prometheus rules of the run. */
export function metricsOf(run: RunRecord): Metric[] {
  const rules = new Map(run.steps.flatMap((s) => (s.serverMetrics ?? []).map((m) => [m.name, m.max] as const)));
  const server = [...rules].map(([name, max]): Metric => ({
    key: name, unit: '', value: (s) => s.serverMetrics?.find((m) => m.name === name)?.value ?? null, 
    // Compared runs can have different limits for the same rule.
    limit: (r) => r.scenario.slo.prometheus.find((p) => p.name === name)?.max ?? max,
  }));
  return [...METRICS.filter((m) => !m.generator), ...server, ...METRICS.filter((m) => m.generator)];
}

/** Share of the limit that is used up: 1 means the value is exactly at the limit. */
export function utilization(value: number | null, limit: number): number | null {
  if (value === null) return null;
  if (limit === 0) return value > 0 ? Infinity : 0;
  return value / limit;
}

const digits = (size: number): Intl.NumberFormatOptions =>
  size > 0 && size < 1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: size >= 100 ? 1 : 2 };

export const formatNumber = (value: number, language: Language) =>
  new Intl.NumberFormat(language === 'de' ? 'de-DE' : 'en-GB', digits(Math.abs(value))).format(value);

/** Fine enough that a value just above its limit does not look equal to it. */
export function formatAgainst(value: number, limit: number, language: Language): string {
  const text = formatNumber(value, language);
  if (value <= limit || text !== formatNumber(limit, language)) return text;
  return new Intl.NumberFormat(language === 'de' ? 'de-DE' : 'en-GB', { maximumSignificantDigits: 15 }).format(value);
}

/** Names end with their unit, which belongs behind the value in a sentence. */
export function metricName(metric: Pick<Metric, 'key' | 'unit'>, language: Language): string {
  const name = tr(language, metric.key);
  return metric.unit && name.endsWith(` ${metric.unit}`) ? name.slice(0, -metric.unit.length - 1) : name;
}

export function withUnit(value: number, metric: Metric, language: Language): string {
  return `${formatNumber(value, language)}${metric.unit ? ` ${metric.unit}` : ''}`;
}

interface Load {
  metric: Metric;
  value: number;
  limit: number;
  used: number;
}

/** Metrics of one step, the most critical one first. */
export function rankMetrics(run: RunRecord, step: StepRecord, generator = false): Load[] {
  return metricsOf(run)
    .filter((m) => Boolean(m.generator) === generator)
    .flatMap((metric) => {
      const value = metric.value(step);
      const limit = metric.limit(run);
      const used = utilization(value, limit);
      return value === null || used === null ? [] : [{ metric, value, limit, used }];
    })
    .sort((a, b) => b.used - a.used);
}

const LIST_LIMIT = 3;

function describe(run: RunRecord, step: StepRecord, generator: boolean, language: Language): string {
  const over = rankMetrics(run, step, generator)
    .filter((l) => l.used > 1)
    .slice(0, LIST_LIMIT)
    .map((l) => tr(language, 'insight.over', {
      name: metricName(l.metric, language), value: `${formatAgainst(l.value, l.limit, language)}${l.metric.unit ? ` ${l.metric.unit}` : ''}`, limit: withUnit(l.limit, l.metric, language),
    }));
  // Findings without a number, e.g. a missing presenter. They are in the language of the server.
  const others = ((generator ? step.voidReasons : undefined) ?? step.reasons).filter((r) => !/: -?[\d.e+-]+( %)? > -?[\d.e+-]+( %)?$/.test(r));
  return [...over, ...others].slice(0, LIST_LIMIT + 1).join('; ');
}

export interface Headline {
  tone: 'good' | 'limit' | 'unclear';
  title: string;
  lines: string[];
}

/** The answer first: how many users are fine, and what broke beyond that. */
export function headline(run: RunRecord, language: Language): Headline {
  const say = (key: string, vars: Record<string, string | number> = {}) => tr(language, `insight.${key}`, vars);
  const stable = run.steps.filter((s) => s.verdict === 'pass').at(-1);
  const last = run.steps.at(-1);
  const lines: string[] = [];
  const at = (key: string, s: StepRecord, vars: Record<string, string | number> = {}) => say(loadKey(run, key), { load: loadOf(run, s), size: s.usersPerMeeting, ...vars });
  const total = (s: StepRecord) => (run.scenario.meetings > 1 ? at('total', s, { meetings: run.scenario.meetings, total: s.totalUsers }) : '');

  if (last?.verdict === 'fail') lines.push(at('broke', last, { reasons: describe(run, last, false, language) }));
  if (last?.verdict === 'invalid') lines.push(at('voided', last, { reasons: describe(run, last, true, language) }));
  if (stable) {
    const [tightest] = rankMetrics(run, stable);
    if (tightest && tightest.used > 0) {
      lines.push(at('tightest', stable, {
        name: metricName(tightest.metric, language), value: withUnit(tightest.value, tightest.metric, language),
        percent: Math.round(tightest.used * 100), limit: withUnit(tightest.limit, tightest.metric, language),
      }));
    }
  }

  if (run.outcome === 'completed' && stable) {
    return { tone: 'good', title: at('completed', stable) + total(stable), lines };
  }
  if (run.outcome === 'limit-found') {
    return stable
      ? { tone: 'limit', title: at('limit', stable) + total(stable), lines }
      : { tone: 'limit', title: last ? at('tooMuch', last) : '', lines };
  }
  if (!run.outcome) return { tone: 'unclear', title: say('running'), lines };
  if (stable) lines.unshift(at('validUntil', stable) + total(stable));
  return { tone: 'unclear', title: say(run.outcome === 'invalid' ? 'invalid' : run.outcome === 'aborted' ? 'aborted' : 'error'), lines };
}

export interface Note {
  ok: boolean;
  text: string;
}

const SHORT_WINDOW_SECONDS = 120;
/** Below this number, a P95 is simply the slowest value. */
const MIN_JOINS_FOR_P95 = 20;

/** How far the result can be trusted, and what would make it more reliable. */
export function reliability(run: RunRecord, language: Language): Note[] {
  const { steps, scenario } = run;
  if (steps.length === 0) return [];
  const notes: Note[] = [];
  const add = (ok: boolean, key: string, vars: Record<string, string | number> = {}) =>
    notes.push({ ok, text: tr(language, `insight.note.${key}`, vars) });

  const cpu = steps.flatMap((s) => (s.botCpuP95Pct === null ? [] : [s.botCpuP95Pct]));
  if (steps.some((s) => s.verdict === 'invalid')) add(false, 'generatorLimit');
  else if (cpu.length === 0) add(false, 'noCpu');
  else add(true, 'generator', { value: formatNumber(Math.max(...cpu), language), limit: formatNumber(scenario.slo.maxBotCpuPct, language) });

  const intervals = steps.reduce((sum, s) => sum + (s.basis?.samples ?? 0), 0);
  const seconds = scenario.load.holdSeconds;
  if (intervals > 0) add(seconds >= SHORT_WINDOW_SECONDS, seconds >= SHORT_WINDOW_SECONDS ? 'data' : 'shortData', { seconds, intervals: formatNumber(intervals, language) });

  const failed = steps.find((s) => s.verdict === 'fail');
  const stable = steps.filter((s) => s.verdict === 'pass').at(-1);
  if (failed && stable) add(true, loadKey(run, 'between'), { from: loadOf(run, stable), to: loadOf(run, failed) });
  else if (failed) add(false, loadKey(run, 'below'), { to: loadOf(run, failed) });
  else if (run.outcome === 'completed') add(true, 'atLeast');

  const joins = Math.min(...steps.map((s) => s.basis?.joins || Infinity));
  if (joins < MIN_JOINS_FOR_P95) add(false, 'fewJoins', { joins });

  const paths = [...new Set(steps.flatMap((s) => Object.keys(s.mediaPaths)))];
  if (paths.length && paths.every((p) => p.split('+').every((part) => /tcp|tls/.test(part)))) add(false, 'tcp');
  if (scenario.slo.prometheus.length === 0) add(false, 'noServer');
  add(false, 'single');
  return notes;
}

/** Repeated runs of one scenario show the spread that a single run hides. */
export function repeatability(runs: RunRecord[], language: Language): string | undefined {
  const [first] = runs;
  const load = (r: RunRecord) => JSON.stringify([r.scenario.name, r.scenario.target, r.scenario.meetings, r.scenario.meeting, r.scenario.roles, r.scenario.load, r.scenario.slo, r.scenario.bot]);
  if (!first || runs.length < 2 || runs.some((r) => load(r) !== load(first))) return undefined;
  const valid = runs.filter((r) => r.outcome === 'completed' || r.outcome === 'limit-found').map((r) => stableLoad(r) ?? 0);
  if (valid.length < 2) return undefined;
  const [min, max] = [Math.min(...valid), Math.max(...valid)];
  return tr(language, loadKey(first, min === max ? 'insight.repeatSame' : 'insight.repeatSpread'), { runs: valid.length, min, max });
}
