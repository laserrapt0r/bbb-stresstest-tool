import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCharts, esc, niceScale, renderChart, renderChartGrid, renderTimeline } from '../src/controller/charts.ts';
import { formatNumber, headline, reliability, repeatability } from '../src/controller/insights.ts';
import { renderCsv, renderMetrics } from '../src/controller/report.ts';
import { grafanaLink, limitMatrix, renderCompareReport, renderCompareView, renderRunReport } from '../src/controller/reportHtml.ts';
import type { Run, RunRecord, StepRecord } from '../src/controller/runner.ts';
import { Series, seriesRequestSchema, type RunStarter } from '../src/controller/series.ts';
import { dictionaries } from '../src/shared/i18n.ts';
import { scenarioSchema } from '../src/shared/scenario.ts';

const scenario = scenarioSchema.parse({
  name: 'Demo <script>alert(1)</script>', target: 't', roles: [{ name: 'a', fill: true }],
  load: { mode: 'steps', startUsers: 10, stepUsers: 10, maxUsers: 30 },
});
const step = (users: number, over: Partial<StepRecord> = {}): StepRecord => ({
  verdict: 'pass', reasons: [], joinFailurePct: 0, joinP95Seconds: 5, audioLossPct: 0.5, videoLossPct: 1, jitterP95Ms: 10, rttP95Ms: 20,
  freezesPerMinute: 0.2, audioPackets: 1, videoPackets: 1, framesDecoded: 1, botCpuP95Pct: 40, botThrottledP95Pct: 0, mediaPaths: { 'relay/tls': users },
  usersPerMeeting: users, totalUsers: users, meetingInfo: [], startedAt: '', finishedAt: '', ...over,
});
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1', createdAt: '2026-11-02T10:00:00.000Z', finishedAt: '2026-11-02T10:30:00.000Z', scenario, phase: 'finished', outcome: 'limit-found', capacityUsers: 20,
  steps: [step(10), step(20), step(30, { verdict: 'fail', freezesPerMinute: 9, reasons: ['x'] })], log: [{ at: '2026-11-02T10:00:00.000Z', text: 'hello <b>' }], ...over,
});

test('Y axis uses round ticks', () => {
  assert.deepEqual(niceScale(3.2), { max: 4, step: 1 });
  assert.deepEqual(niceScale(61), { max: 80, step: 20 });
  assert.deepEqual(niceScale(400), { max: 400, step: 100 });
  assert.deepEqual(niceScale(0), { max: 1, step: 0.25 });
});

test('Charts use one axis per measure and show the limit', () => {
  const charts = buildCharts([run()], 'en');
  assert.equal(charts.length, 11);
  const svg = renderChart(charts[2]!, 'en');
  assert.match(svg, /class="limit"/);
  assert.match(svg, /ring-fail/);
  assert.match(svg, /data-chart=/);
});

test('A single step gives no chart, the table carries the values', () => {
  assert.match(renderChartGrid([run({ steps: [step(10)] })], 'en'), /at least two load steps/);
});

test('Limits are only drawn if all compared runs share them', () => {
  const other = run({ id: 'r2', scenario: { ...scenario, slo: { ...scenario.slo, maxRttMs: 999 } } });
  const charts = buildCharts([run(), other], 'en');
  assert.equal(charts.find((c) => c.title.startsWith('RTT'))?.limit, null);
  assert.equal(charts.find((c) => c.title.startsWith('Jitter'))?.limit, 60);
});

test('Prometheus rules become their own charts', () => {
  const steps = [10, 20].map((u) => step(u, { serverMetrics: [{ name: 'BBB CPU %', value: u, max: 85 }] }));
  const chart = buildCharts([run({ steps })], 'en').find((c) => c.title === 'BBB CPU %');
  assert.equal(chart?.limit, 85);
});

test('The report is self-contained and escapes user input', () => {
  const html = renderRunReport(run(), 'de', 'https://grafana.example/d/x');
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /hello <b>/);
  assert.doesNotMatch(html, /src="|href="\/|rel="stylesheet"/);
  assert.match(html, /Lasttest-Bericht/);
  assert.match(html, /grafana\.example/);
  assert.match(renderRunReport(run(), 'en'), /Load test report/);
  assert.match(renderCompareReport([run(), run({ id: 'r2' })], 'en'), /Load test comparison/);
});

test('The report leads with the answer and names what broke', () => {
  const found = headline(run(), 'en');
  assert.equal(found.title, 'Stable up to 20 users per meeting');
  assert.match(found.lines[0]!, /Limit at 30 users: Freezes.* 9 \(allowed 3\)/);
  assert.equal(headline(run({ outcome: 'completed', steps: [step(10)] }), 'en').tone, 'good');
  assert.equal(headline(run({ steps: [step(10, { verdict: 'fail', joinFailurePct: 50 })] }), 'en').title, 'Even 10 users per meeting were too many');
  assert.equal(headline(run({ outcome: 'error', steps: [] }), 'en').tone, 'unclear');
});

test('The report states how reliable the result is', () => {
  const texts = (over: Partial<RunRecord>) => reliability(run(over), 'en').map((n) => n.text).join(' ');
  assert.match(texts({}), /between 20 and 30 users/);
  assert.match(texts({}), /single run/);
  assert.match(texts({ steps: [step(10, { basis: { bots: 10, samples: 360, joins: 10 } })] }), /only 10 joins/);
  const same = [run(), run({ id: 'r2', capacityUsers: 10 })];
  assert.match(repeatability(same, 'en')!, /10 to 20 stable users/);
  assert.equal(repeatability([run(), run({ scenario: { ...scenario, meetings: 2 } })], 'en'), undefined);
});

test('The timeline works for a single step and marks the measuring window', () => {
  const timeline = [0, 15, 30, 45].map((t) => ({ t, bots: 5, audioLossPct: 0, videoLossPct: 0, freezesPerMinute: 0, rttP95Ms: 9, botCpuP95Pct: 20 }));
  const html = renderTimeline(run({ timeline, steps: [step(5, { measuredFrom: '2026-11-02T10:00:15.000Z', measuredTo: '2026-11-02T10:00:45.000Z' })] }), 'de');
  assert.equal(html.match(/<figure/g)?.length, 6);
  assert.equal(html.match(/class="band"/g)?.length, 6);
  assert.equal(renderTimeline(run(), 'de'), '');
});

test('Grafana link covers the run and selects it', () => {
  assert.equal(grafanaLink(undefined, run()), undefined);
  const link = grafanaLink('https://g/d/x?orgId=1', run()) ?? '';
  assert.match(link, /orgId=1&from=\d+&to=\d+&var-run=r1$/);
});

test('CSV carries server metrics', () => {
  const steps = [step(10, { serverMetrics: [{ name: 'cpu', value: 7, max: 9 }] })];
  assert.match(renderCsv(run({ steps })), /cpu=7/);
});

test('Metrics contain quality values and escape labels', () => {
  const status = { registered: 1, expected: 1, byState: { joined: 1 }, stepCount: 1, usersPerMeeting: 10, quality: step(10) };
  const fake = { id: 'r"1', status: () => status, record: run() } as unknown as Run;
  const text = renderMetrics([fake]);
  assert.match(text, /# TYPE bbb_stress_freezes_per_minute gauge/);
  assert.match(text, /bbb_stress_audio_loss_percent\{run="r\\"1",.*\} 0\.5/);
  assert.match(text, /bbb_stress_stable_users\{.*\} 20/);
});

const fakeStarter = (outcomes: string[], started: string[], selfTestPasses = true): RunStarter => ({
  async selfTest(target) {
    started.push(`selftest:${target}`);
    return { id: 'selftest', done: Promise.resolve(selfTestPasses), stop() {} };
  },
  async start(s) {
    started.push(s.name);
    const outcome = outcomes[started.length - 1] ?? 'completed';
    if (outcome === 'throw') throw new Error('busy');
    return { id: `run${started.length}`, done: Promise.resolve(outcome as never), stop() {} };
  },
});
const request = (over = {}) => seriesRequestSchema.parse({ name: 's', scenarios: ['a', 'b', 'c'], pauseSeconds: 0, ...over });
const three = ['a', 'b', 'c'].map((name) => ({ ...scenario, name }));
const save = async () => {};

test('Series runs all scenarios in order', async () => {
  const started: string[] = [];
  const series = new Series(request(), three, fakeStarter(['limit-found', 'invalid'], started), save);
  await series.execute();
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(series.record.state, 'finished');
  assert.deepEqual(series.record.runIds, ['run1', 'run2', 'run3']);
});

test('Series stops after an error unless told to continue', async () => {
  let started: string[] = [];
  let series = new Series(request(), three, fakeStarter(['error'], started), save);
  await series.execute();
  assert.deepEqual(started, ['a']);
  assert.equal(series.record.state, 'error');
  started = [];
  series = new Series(request({ continueOnError: true }), three, fakeStarter(['error'], started), save);
  await series.execute();
  assert.equal(started.length, 3);
  assert.equal(series.record.state, 'finished');
});

test('Series ends when a run cannot start', async () => {
  const series = new Series(request(), three, fakeStarter(['completed', 'throw'], []), save);
  await series.execute();
  assert.equal(series.record.state, 'error');
  assert.match(series.record.message ?? '', /busy/);
});

test('Series runs one self-test per target first', async () => {
  const started: string[] = [];
  const series = new Series(request({ selfTest: true }), three, fakeStarter([], started), save);
  await series.execute();
  assert.deepEqual(started, ['selftest:t', 'a', 'b', 'c']);
  assert.deepEqual(series.record.selfTestRunIds, ['selftest']);
  assert.equal(series.record.runIds.includes('selftest'), false);
});

test('A failed self-test starts no run', async () => {
  const started: string[] = [];
  const series = new Series(request({ selfTest: true }), three, fakeStarter([], started, false), save);
  await series.execute();
  assert.deepEqual(started, ['selftest:t']);
  assert.equal(series.record.state, 'error');
});

test('Series stop aborts the running scenario and skips the rest', async () => {
  const started: string[] = [];
  let finish: (o: never) => void = () => {};
  let stopped = false;
  const starter: RunStarter = {
    selfTest: async () => ({ id: 'x', done: Promise.resolve(true), stop() {} }),
    async start(s) {
      started.push(s.name);
      return { id: 'r', done: new Promise((resolve) => { finish = resolve; }), stop() { stopped = true; finish('aborted' as never); } };
    },
  };
  const series = new Series(request(), three, starter, save);
  const done = series.execute();
  await new Promise((resolve) => setImmediate(resolve));
  series.stop();
  await done;
  assert.equal(stopped, true);
  assert.deepEqual(started, ['a']);
  assert.equal(series.record.state, 'aborted');
});

test('HTML helper escapes quotes for attributes', () => {
  assert.equal(esc(`a"'<`), 'a&#34;&#39;&#60;');
});

test('All verdict and outcome texts exist in both languages', () => {
  for (const key of ['verdict.pass', 'verdict.fail', 'verdict.invalid', 'outcome.limit-found', 'outcome.error']) {
    assert.ok(key in dictionaries.de && key in dictionaries.en, key);
  }
});

test('Only measures that broke their limit get a ring', () => {
  const r = run({ steps: [step(30, { verdict: 'fail', audioLossPct: 9 })] });
  const marks = buildCharts([r], 'en').map((c) => c.series[0]!.points[0]!.verdict);
  assert.equal(marks.filter((v) => v === 'fail').length, 1);
});

test('Values next to their limit stay distinguishable', () => {
  assert.equal(formatNumber(400.4, 'de'), '400,4');
  assert.equal(formatNumber(0.004, 'en'), '0.004');
  assert.equal(formatNumber(1.234, 'en'), '1.23');
});

test('Without a bot in the meeting, the report claims no media quality', () => {
  const empty = run({ capacityUsers: undefined, steps: [step(10, { verdict: 'fail', joinFailurePct: 100, joinP95Seconds: null, noMediaPct: 0, affectedPct: 0, audioLossPct: 0, basis: { bots: 0, samples: 0, joins: 0 } })] });
  assert.match(limitMatrix(empty, 'en'), /Audio loss<\/th><td class="num allowed">3 %<\/td><td class="num">–/);
  assert.ok(!reliability(empty, 'en').some((n) => /only 0 joins/.test(n.text)));
});

test('Different meeting settings are no repetitions, each run keeps its own rule limit', () => {
  const other = run({ id: 'r2', scenario: { ...scenario, meeting: { createParams: { audioBridge: 'livekit' } } } });
  assert.equal(repeatability([run(), other], 'en'), undefined);
  const withRule = (max: number, verdict: 'pass' | 'fail') => run({
    scenario: { ...scenario, slo: { ...scenario.slo, prometheus: [{ name: 'cpu', query: 'q', max }] } },
    steps: [10, 20].map((u) => step(u, { verdict, serverMetrics: [{ name: 'cpu', value: 85, max }] })),
  });
  const chart = buildCharts([withRule(80, 'fail'), withRule(90, 'pass')], 'en').find((c) => c.title === 'cpu');
  assert.deepEqual(chart?.series.map((s) => s.points[0]?.verdict), ['fail', 'pass']);
});

test('Labels of the x axis do not overlap, the last step keeps its label', () => {
  const steps = [200, 400, 600, 605].map((u) => step(u));
  const svg = renderChart(buildCharts([run({ steps })], 'en')[0]!, 'en');
  const labels = [...svg.matchAll(/text-anchor="middle">(\d+)</g)].map((m) => m[1]);
  assert.deepEqual(labels, ['200', '400', '605']);
});

test('Comparing runs with a fixed load still shows the measurements', () => {
  assert.match(renderCompareView([run({ steps: [step(20)] }), run({ id: 'r2', steps: [step(20)] })], 'en'), /<h3>[^]*<td>0.5<\/td>/);
});

test('A stopped self-test aborts the series and gives no advice on errors', async () => {
  const series = new Series(seriesRequestSchema.parse({ name: 's', scenarios: ['a'], selfTest: true }), [scenario], {
    start: async () => { throw new Error('must not start'); },
    selfTest: async () => ({ id: 'x', done: Promise.resolve('aborted' as const), stop() {} }),
  }, async () => {});
  await series.execute();
  assert.equal(series.record.state, 'aborted');
  const html = renderRunReport(run({ kind: 'selftest', outcome: 'aborted', selfTest: { ok: false, checks: [{ id: 'start', status: 'fail' }] } }), 'en');
  assert.doesNotMatch(html, /Check API URL/);
});

test('Large axis values fit into the margin', () => {
  const steps = [10, 20].map((u) => step(u, { serverMetrics: [{ name: 'net', value: 1e8, max: 1.25e8 }] }));
  const svg = renderChart(buildCharts([run({ steps })], 'en').find((c) => c.title === 'net')!, 'en');
  assert.match(svg, />1E8<\/text>/);
});

test('The headline keeps reasons that only look like a number, the legend explains only rings that exist', () => {
  const invalid = run({ outcome: 'invalid', steps: [step(10), step(20, { verdict: 'invalid', reasons: ['No Prometheus value for: Load > 4'] })] });
  assert.match(headline(invalid, 'en').lines.join(' '), /Load > 4/);
  const other = run({ steps: [step(10), step(20, { verdict: 'fail', reasons: ['BBB reports 19 instead of 20 participants'] })] });
  assert.doesNotMatch(renderChartGrid([other], 'en'), /ring-fail/);
});

const info = (participantCount: number, videoCount: number) => ({ running: true, participantCount, moderatorCount: 0, listenerCount: 0, voiceParticipantCount: 0, videoCount });
const cells = (r: RunRecord) => { const [head, row] = renderCsv(r).split('\n').map((l) => l.slice(1, -1).split('","')); return Object.fromEntries(head!.map((h, i) => [h, row![i]])); };

test('Nothing received is not a perfect value, neither in the report nor in the CSV', () => {
  const silent = run({ steps: [step(10, { verdict: 'fail', audioPackets: 0, videoPackets: 0, audioLossPct: 0, videoLossPct: 0, freezesPerMinute: 0, noMediaPct: 100 })] });
  const matrix = limitMatrix(silent, 'en');
  for (const name of ['Audio loss', 'Video loss']) assert.match(matrix, new RegExp(`${name}</th><td class="num allowed">3 %</td><td class="num">–`));
  assert.deepEqual([cells(silent).audioLossPct, cells(silent).freezesPerMinute, cells(silent).noMediaPct], ['', '', '100']);
  const lost = run({ steps: [step(10, { audioPackets: 0, audioLossPct: 100 })] });
  assert.equal(cells(lost).audioLossPct, '100');
});

test('Missing answers of BBB are no counts', () => {
  const two = { ...scenario, meetings: 2 };
  assert.equal(cells(run({ scenario: two, steps: [step(10, { meetingInfo: [info(10, 1)] })] })).participants, '');
  assert.equal(cells(run({ scenario: two, steps: [step(10, { meetingInfo: [info(10, 1), info(9, 1)] })] })).participants, '19');
});

test('An invalid step only names what voids it', () => {
  const invalid = run({ outcome: 'invalid', capacityUsers: undefined, steps: [step(10, { verdict: 'invalid', affectedPct: 100, voidReasons: ['2 bots broke'], reasons: ['2 bots broke', 'BBB reports 1'] })] });
  assert.match(headline(invalid, 'en').lines.join(), /2 bots broke/);
  assert.doesNotMatch(headline(invalid, 'en').lines.join(), /BBB reports/);
  assert.doesNotMatch(renderRunReport(invalid, 'en'), /<b>100 %<\/b>/);
});

test('A rule just above its limit, without a value or with an odd name', () => {
  const rules = [{ name: 'constructor', query: 'q', max: 1000 }];
  const ruled = run({ scenario: { ...scenario, slo: { ...scenario.slo, prometheus: rules } }, steps: [step(10, { verdict: 'fail', serverMetrics: [{ name: 'constructor', value: 1000.04, max: 1000 }] })] });
  assert.match(renderRunReport(ruled, 'en'), /constructor 1,000\.04 \(allowed 1,000\)/);
  assert.ok(!reliability({ ...ruled, steps: [step(10)] }, 'en').some((n) => /slo\.prometheus/.test(n.text)));
});

test('A step without joins does not hide the few joins of another', () => {
  const steps = [step(10, { basis: { bots: 5, samples: 9, joins: 5 } }), step(20, { basis: { bots: 5, samples: 9, joins: 0 } })];
  assert.ok(reliability(run({ steps }), 'en').some((n) => /only 5 joins/.test(n.text)));
});

test('The CSV holds no formulas, old records without an end keep their Grafana range', () => {
  assert.match(renderCsv(run({ steps: [step(10, { reasons: ['=1+1'] })] })), /"'=1\+1"/);
  const old = run({ finishedAt: undefined, log: [{ at: '2026-11-02T10:20:00.000Z', text: 'x' }] });
  assert.match(grafanaLink('https://g/d', old)!, new RegExp(`to=${Date.parse('2026-11-02T10:21:00.000Z')}&`));
});

test('A printed report splits many steps, so the violated limit stays on the page', () => {
  const steps = Array.from({ length: 15 }, (_, i) => step((i + 1) * 10, i === 14 ? { verdict: 'fail', rttP95Ms: 999 } : {}));
  const printed = limitMatrix(run({ steps }), 'en').split('only-print')[1]!;
  assert.equal(printed.match(/<table/g)?.length, 2);
  assert.match(printed, /✕ 999/);
  assert.doesNotMatch(limitMatrix(run(), 'en'), /only-print/);
});

test('A single value between two gaps stays visible in the timeline', () => {
  const timeline = [null, 1, null, null].map((v, i) => ({ t: i * 15, bots: 5, audioLossPct: v ?? (i === 3 ? 2 : null), videoLossPct: 0, freezesPerMinute: 0, rttP95Ms: 9, botCpuP95Pct: 20 }));
  assert.equal(renderTimeline(run({ timeline }), 'en').match(/<circle class="dot s1"/g)?.length, 2);
});

test('Negative values of a rule stay inside the chart', () => {
  const steps = [10, 20].map((u) => step(u, { serverMetrics: [{ name: 'delta', value: -50 * u, max: 1 }] }));
  const chart = buildCharts([run({ steps })], 'en').find((c) => c.title === 'delta')!;
  const ys = [...renderChart(chart, 'en').matchAll(/cy="([\d.-]+)"/g)].map((m) => Number(m[1]));
  assert.ok(ys.length > 0 && ys.every((y) => y <= 170));
});

test('A stop while the start waits for free resources aborts the series', async () => {
  let asked: () => boolean = () => false;
  let fail: (err: Error) => void = () => {};
  const starter: RunStarter = {
    selfTest: async () => ({ id: 'x', done: Promise.resolve(true), stop() {} }),
    start: (_s, _id, stopped) => { asked = stopped; return new Promise((_, reject) => { fail = reject; }); },
  };
  const series = new Series(request(), three, starter, save);
  const done = series.execute();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked(), false);
  series.stop();
  assert.equal(asked(), true);
  fail(new Error('no capacity'));
  await done;
  assert.equal(series.record.state, 'aborted');
});

test('Growing number of meetings: report, comparison and metrics count meetings', () => {
  const load = { mode: 'meetings' as const, usersPerMeeting: 10, startMeetings: 5, stepMeetings: 5, joinPerSecond: 1, holdSeconds: 180, settleSeconds: 30 };
  const at = (meetings: number, over = {}) => step(10, { meetings, totalUsers: meetings * 10, ...over });
  const growing = run({
    scenario: { ...scenario, meetings: 30, load }, capacityUsers: 10, capacityMeetings: 10,
    steps: [at(5), at(10), at(15, { verdict: 'fail', freezesPerMinute: 9, reasons: ['Freezes/min: 9 > 3'] })],
  });
  const found = headline(growing, 'en');
  assert.equal(found.title, 'Stable up to 10 meetings with 10 users each (100 in total)');
  assert.match(found.lines[0]!, /Limit at 15 meetings/);
  assert.match(headline(growing, 'de').title, /^Stabil bis 10 Sitzungen mit je 10 Nutzern/);
  assert.match(reliability(growing, 'en').map((n) => n.text).join(' '), /between 10 and 15 meetings/);
  assert.match(repeatability([growing, { ...growing, id: 'r2', capacityMeetings: 5 }], 'en')!, /5 to 10 stable meetings/);
  assert.deepEqual(buildCharts([growing], 'en')[0]!.series[0]!.points.map((p) => p.x), [5, 10, 15]);
  // Only the total of users fits both kinds of load.
  const mixed = buildCharts([growing, run()], 'en')[0]!;
  assert.equal(mixed.xLabel, 'users in total');
  assert.deepEqual(mixed.series[0]!.points.map((p) => p.x), [50, 100, 150]);
  const compared = renderCompareReport([growing, run()], 'en');
  assert.match(compared, /10 × 10/);
  assert.match(compared, /1 × 20/);
  assert.match(renderRunReport(growing, 'en'), /5 to 30 meetings with 10 users each in steps of 5/);
  assert.doesNotMatch(renderRunReport(growing, 'de').split('<main')[1]!.split('<script>')[0]!, /\{\w+\}|insight\.|report\./);
  assert.match(renderCsv(growing).split('\n')[2]!, /"10"$/);
  const status = { registered: 1, expected: 1, byState: {}, stepCount: 3, usersPerMeeting: 10, meetings: 15 };
  const text = renderMetrics([{ id: 'r', status: () => status, record: growing } as unknown as Run]);
  assert.match(text, /bbb_stress_meetings\{.*\} 15/);
  assert.match(text, /bbb_stress_stable_meetings\{.*\} 10/);
});
