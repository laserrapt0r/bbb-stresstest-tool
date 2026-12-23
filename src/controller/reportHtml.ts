import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from '../shared/i18n.js';
import { tr } from '../shared/i18n.js';
import { esc, renderChartGrid, renderTimeline, runLabel, scenarioName } from './charts.js';
import { formatAgainst, formatNumber, growsMeetings, headline, loadKey, loadOf, metricName, metricsOf, reliability, repeatability, utilization, withUnit } from './insights.js';
import { shownQuality } from '../shared/evaluate.js';
import { roleSize } from '../shared/plan.js';
import type { RunRecord, StepRecord } from './runner.js';
import { renderSelfTest } from './selftest.js';

const publicDir = join(dirname(fileURLToPath(import.meta.url)), 'public');
const asset = (name: string) => readFileSync(join(publicDir, name), 'utf8');

export function grafanaLink(base: string | undefined, run: RunRecord): string | undefined {
  if (!base) return undefined;
  const pad = 60_000;
  const from = new Date(run.createdAt).getTime() - pad;
  const to = new Date(run.finishedAt ?? (run.phase === 'finished' ? run.log?.at(-1)?.at : undefined) ?? Date.now()).getTime() + pad;
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}from=${from}&to=${to}&var-run=${encodeURIComponent(run.id)}`;
}

export function mediaPaths(run: RunRecord): string {
  return [...new Set(run.steps.flatMap((s) => Object.keys(s.mediaPaths)))].join(', ') || '–';
}

/** Undefined if a meeting is missing: the sum of the others would read as the number of all. */
export function bbbCounts(run: RunRecord, step: StepRecord): { participants: number; videos: number } | undefined {
  if (step.meetingInfo.length < (step.meetings ?? run.scenario.meetings)) return undefined;
  const sum = (key: 'participantCount' | 'videoCount') => step.meetingInfo.reduce((t, m) => t + m[key], 0);
  return { participants: sum('participantCount'), videos: sum('videoCount') };
}

export function stepsTable(run: RunRecord, language: Language): string {
  const fixed = (value: number | null | undefined) => (value === null || value === undefined ? '–' : formatNumber(value, language));
  const head = [loadKey(run, 'report.usersPerMeeting'), 'report.result', 'report.joinFailure', 'report.joinP95', 'report.audioLoss', 'report.videoLoss', 'report.jitter', 'report.rtt', 'report.freezes', 'report.affected', 'report.botCpuShort', 'report.bbbCounts', 'report.mediaPath', 'report.reason'];
  const rows = run.steps.map((s) => {
    const quality = shownQuality(s);
    const counts = bbbCounts(run, s);
    const cells = [
      loadOf(run, s),
      `<span class="verdict ${s.verdict}">${esc(tr(language, `verdict.${s.verdict}`))}</span>`,
      fixed(s.joinFailurePct), fixed(s.joinP95Seconds), fixed(quality.audioLossPct), fixed(quality.videoLossPct), fixed(s.jitterP95Ms), fixed(s.rttP95Ms),
      fixed(quality.freezesPerMinute), fixed(quality.affectedPct), fixed(s.botCpuP95Pct), counts ? `${counts.participants}/${counts.videos}` : '–',
      esc(Object.entries(s.mediaPaths).map(([path, n]) => `${path}: ${n}`).join(', ')),
      esc(s.reasons.join('; ')),
    ];
    return `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
  });
  return `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(tr(language, h))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function rolesTable(run: RunRecord, language: Language): string {
  const yes = (v: boolean | undefined) => esc(tr(language, v ? 'report.yes' : 'report.no'));
  const head = ['report.role', 'report.count', 'report.moderator', 'report.audio', 'report.camera', 'report.screen', 'report.botSize'];
  const rows = run.scenario.roles.map(
    (r) => `<tr><td>${esc(r.name)}</td><td>${r.fill ? esc(tr(language, 'report.fill')) : r.count}</td><td>${yes(r.moderator)}</td><td>${esc(tr(language, `report.audio.${r.audio}`))}${r.muted ? ` (${esc(tr(language, 'report.muted'))})` : ''}</td><td>${yes(r.webcam)}</td><td>${yes(r.screenshare)}</td><td>${esc(Object.values(roleSize(run.scenario, r)).join(' / '))}</td></tr>`,
  );
  return `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(tr(language, h))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function duration(run: RunRecord): string {
  if (!run.finishedAt) return '–';
  const seconds = Math.round((new Date(run.finishedAt).getTime() - new Date(run.createdAt).getTime()) / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

function tile(value: string, label: string): string {
  return `<div class="tile"><b>${esc(value)}</b><small>${esc(label)}</small></div>`;
}

export function runTiles(run: RunRecord, language: Language): string {
  const { steps } = run;
  const failed = steps.find((s) => s.verdict === 'fail');
  const last = steps.at(-1);
  const show = (value: number | undefined) => (value === undefined ? '–' : formatNumber(value, language));
  return `<div class="tiles">${[
    failed ? tile(show(loadOf(run, failed)), tr(language, loadKey(run, 'report.firstLimit'))) : tile(show(last && loadOf(run, last)), tr(language, loadKey(run, 'report.maxTested'))),
    ...(last?.affectedPct !== undefined && last.basis?.bots !== 0 && last.verdict !== 'invalid' ? [tile(`${show(last.affectedPct)} %`, tr(language, loadKey(run, 'report.affectedTile'), { load: loadOf(run, last) }))] : []),
    tile(mediaPaths(run), tr(language, 'report.mediaPath')),
    tile(duration(run), tr(language, 'report.duration')),
  ].join('')}</div>`;
}

function headlineBox(run: RunRecord, language: Language): string {
  const { tone, title, lines } = headline(run, language);
  const icon = { good: '✓', limit: '▲', unclear: '?' }[tone];
  return `<section class="headline ${tone}"><span class="icon" aria-hidden="true">${icon}</span><div><h2>${esc(title)}</h2>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}</div></section>`;
}

/** More columns do not fit on a printed page, and the last ones hold the violated limit. */
const PRINTED_STEPS = 10;

/** The whole run at a glance: every measurement of every step, colored by the used share of its limit. */
export function limitMatrix(run: RunRecord, language: Language): string {
  if (run.steps.length === 0) return '';
  const table = (steps: StepRecord[]) => matrixTable(run, steps, language);
  const parts = Array.from({ length: Math.ceil(run.steps.length / PRINTED_STEPS) }, (_, i) => run.steps.slice(i * PRINTED_STEPS, (i + 1) * PRINTED_STEPS));
  const tables = parts.length > 1 ? `<div class="only-screen">${table(run.steps)}</div><div class="only-print">${parts.map(table).join('')}</div>` : table(run.steps);
  return `<p class="muted">${esc(tr(language, 'report.overviewNote'))}</p>${tables}`;
}

function matrixTable(run: RunRecord, steps: StepRecord[], language: Language): string {
  const icon = { pass: '✓', fail: '✕', invalid: '?' };
  const head = steps.map((s) => `<th class="num">${formatNumber(loadOf(run, s), language)} <span class="verdict ${s.verdict}" title="${esc(tr(language, `verdict.${s.verdict}`))}">${icon[s.verdict]}</span></th>`).join('');
  const row = (metric: ReturnType<typeof metricsOf>[number]) => {
    const limit = metric.limit(run);
    const cells = steps.map((s) => {
      const value = metric.value(s);
      const used = utilization(value, limit);
      if (value === null || used === null) return '<td class="num">–</td>';
      if (used > 1) return `<td class="num over">✕ ${esc(formatAgainst(value, limit, language))}</td>`;
      return `<td class="num" style="--used:${Math.round(used * 60)}%">${esc(formatNumber(value, language))}</td>`;
    });
    return `<tr><th scope="row">${esc(metricName(metric, language))}</th><td class="num allowed">${esc(withUnit(limit, metric, language))}</td>${cells.join('')}</tr>`;
  };
  const group = (key: string, generator: boolean) =>
    `<tr class="group"><th colspan="${steps.length + 2}">${esc(tr(language, key))}</th></tr>${metricsOf(run).filter((m) => Boolean(m.generator) === generator).map(row).join('')}`;
  return `<div class="scroll"><table class="matrix"><thead><tr><th>${esc(tr(language, loadKey(run, 'report.usersPerMeeting')))}</th><th class="num">${esc(tr(language, 'report.allowed'))}</th>${head}</tr></thead><tbody>${group('report.quality', false)}${group('report.generatorRows', true)}</tbody></table></div>`;
}

function reliabilityList(run: RunRecord, language: Language): string {
  const notes = reliability(run, language);
  if (notes.length === 0) return '';
  const items = notes.map((n) => `<li class="${n.ok ? 'ok' : 'hint'}"><span aria-hidden="true">${n.ok ? '✓' : '!'}</span>${esc(n.text)}</li>`);
  return `<h2>${esc(tr(language, 'report.reliability'))}</h2><ul class="notes">${items.join('')}</ul>`;
}

/** The part that the web UI shows as well. */
function overview(run: RunRecord, language: Language): string {
  const timeline = renderTimeline(run, language);
  return `${headlineBox(run, language)}
${runTiles(run, language)}
${run.steps.length ? `<div class="split"><section><h2>${esc(tr(language, 'report.overview'))}</h2>${limitMatrix(run, language)}</section><section class="side">${reliabilityList(run, language)}</section></div>` : ''}
${run.steps.length > 1 ? `<h2>${esc(tr(language, 'report.charts'))}</h2>${renderChartGrid([run], language)}` : ''}
${timeline ? `<h2>${esc(tr(language, 'report.timeline'))}</h2>${timeline}` : ''}`;
}

export function compareTable(runs: RunRecord[], language: Language): string {
  // As soon as one run adds meetings, a single number no longer tells the load.
  const pairs = runs.some(growsMeetings);
  const head = ['report.run', 'report.target', ...(pairs ? ['report.stableMeetings'] : ['report.meetings', 'report.stable']), 'report.outcome', 'report.mediaPath'];
  const meetings = (r: RunRecord) => r.capacityMeetings ?? r.scenario.meetings;
  const size = (r: RunRecord) => (r.capacityUsers ?? 0) * (pairs ? meetings(r) : 1);
  const top = Math.max(1, ...runs.map(size));
  const bar = (r: RunRecord) =>
    r.capacityUsers === undefined ? '–' : `<span class="bar" style="width:${Math.round((size(r) / top) * 120)}px"></span>${pairs ? `${formatNumber(meetings(r), language)} × ` : ''}${formatNumber(r.capacityUsers, language)}`;
  const rows = runs.map(
    (r) => `<tr><td>${esc(runLabel(r, language))}</td><td>${esc(r.scenario.target)}</td>${pairs ? '' : `<td>${r.scenario.meetings}</td>`}<td>${bar(r)}</td><td>${esc(tr(language, `outcome.${r.outcome ?? 'error'}`))}</td><td>${esc(mediaPaths(r))}</td></tr>`,
  );
  const repeated = repeatability(runs, language);
  return `${repeated ? `<p><b>${esc(repeated)}</b></p>` : ''}<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${esc(tr(language, h))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

const REPORT_CSS = `
*{box-sizing:border-box}body{margin:0;background:#f6f7f9;font:15px/1.5 system-ui,sans-serif}
main.viz-root{max-width:1100px;margin:0 auto;padding:24px 16px;background:transparent}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 10px}p{margin:0 0 10px}
table{border-collapse:collapse;width:100%;font-size:13px;background:var(--surface-1)}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--hairline);white-space:nowrap}th{color:var(--text-secondary);font-weight:500}
.scroll{overflow-x:auto}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;background:var(--surface-1);border:1px solid var(--hairline);border-radius:8px;padding:12px;margin:0}
a{color:var(--series-1)}details>summary{cursor:pointer}h1+p{margin-bottom:16px}
@media screen and (prefers-color-scheme:dark){body{background:#111110}}
@media print{body{background:#fff;font-size:12px}main.viz-root{padding:0}.scroll{overflow:visible}th,td{white-space:normal}h2{break-after:avoid}}`;

function page(title: string, language: Language, body: string): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${asset('charts.css')}${REPORT_CSS}</style></head><body><main class="viz-root">${body}<p class="muted" style="margin-top:28px">${esc(tr(language, 'report.generated', { date: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC' }))}</p></main><script>${asset('charts.js').replaceAll('</script', '<\\/script')}</script></body></html>`;
}

/** Self-contained: one file with all data, styles and scripts, so it can be mailed or archived. */
export function renderRunReport(run: RunRecord, language: Language, grafanaUrl?: string): string {
  const link = grafanaLink(grafanaUrl, run);
  const { load } = run.scenario;
  const log = run.log.map((l) => `${l.at.slice(11, 19)}  ${l.text}`).join('\n');
  const common = { rate: formatNumber(load.joinPerSecond, language), hold: load.holdSeconds };
  const loadText = load.mode === 'steps'
    ? tr(language, 'report.loadSteps', { start: load.startUsers, max: load.maxUsers, step: load.stepUsers, ...common })
    : load.mode === 'meetings'
    ? tr(language, 'report.loadMeetings', { start: load.startMeetings, max: run.scenario.meetings, step: load.stepMeetings, users: load.usersPerMeeting, ...common })
    : tr(language, 'report.loadFixed', { max: load.usersPerMeeting, ...common });
  const logBlock = `<h2>${esc(tr(language, 'report.log'))}</h2><pre>${esc(log)}</pre>`;
  return page(
    `${tr(language, 'report.title')}: ${scenarioName(run, language)}`,
    language,
    `<h1>${esc(tr(language, 'report.title'))}</h1>
<p class="muted">${esc(scenarioName(run, language))} · ${esc(tr(language, 'report.target'))}: ${esc(run.scenario.target)} · ${esc(tr(language, 'report.started'))}: ${esc(run.createdAt.slice(0, 16).replace('T', ' '))} UTC · ${esc(tr(language, 'report.meetings'))}: ${run.scenario.meetings}${link ? ` · <a href="${esc(link)}">${esc(tr(language, 'report.grafana'))}</a>` : ''}</p>
${run.message ? `<p>${esc(run.message)}</p>` : ''}
${run.botErrors ? `<p class="muted">${esc(run.botErrors)}</p>` : ''}
${run.selfTest ? `${renderSelfTest(run.selfTest, language, run.outcome === 'aborted')}${logBlock}` : `${overview(run, language)}
<h2>${esc(tr(language, 'report.setup'))}</h2><p>${esc(loadText)}</p>${rolesTable(run, language)}
<details class="more"><summary>${esc(tr(language, 'report.details'))}</summary><h2>${esc(tr(language, 'report.steps'))}</h2>${stepsTable(run, language)}${logBlock}</details>`}`,
  );
}

export function renderCompareReport(runs: RunRecord[], language: Language): string {
  return page(
    tr(language, 'report.compareTitle'),
    language,
    `<h1>${esc(tr(language, 'report.compareTitle'))}</h1>
<h2>${esc(tr(language, 'report.comparedRuns'))}</h2>${compareTable(runs, language)}
<h2>${esc(tr(language, 'report.charts'))}</h2><p class="muted">${esc(tr(language, 'report.compareNote'))}</p>${renderChartGrid(runs, language)}
${runs.map((r) => `<h2>${esc(runLabel(r, language))}</h2>${stepsTable(r, language)}`).join('')}`,
  );
}

export function renderCompareView(runs: RunRecord[], language: Language): string {
  const steps = runs.map((r) => `<h3>${esc(runLabel(r, language))}</h3>${stepsTable(r, language)}`).join('');
  return `<div class="viz-root">${compareTable(runs, language)}<p class="muted" style="margin:10px 0">${esc(tr(language, 'report.compareNote'))}</p>${renderChartGrid(runs, language)}${steps}</div>`;
}

export function renderRunView(run: RunRecord, language: Language): string {
  return `<div class="viz-root">${run.selfTest ? renderSelfTest(run.selfTest, language, run.outcome === 'aborted') : overview(run, language)}</div>`;
}
