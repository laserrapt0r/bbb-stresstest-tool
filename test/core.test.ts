import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { BbbClient, escapeXml, presentationXml, signQuery, xmlTag } from '../src/shared/bbbApi.ts';
import { dictionaries, setLanguage, t } from '../src/shared/i18n.ts';
import { evaluateStep, percentile, type StepInput } from '../src/shared/evaluate.ts';
import { botGroups, buildSlots, loadSteps, parseBytes, parseCpu, resourceNeed, validatePlan } from '../src/shared/plan.ts';
import { heartbeatSchema } from '../src/shared/protocol.ts';
import { scenarioSchema, sloSchema } from '../src/shared/scenario.ts';
import { throttledPct } from '../src/bot/rtcStats.ts';
import { joinUserdata } from '../src/bot/userdata.ts';

beforeEach(() => setLanguage('de'));

const base = {
  name: 'x',
  target: 't',
  roles: [
    { name: 'presenter', count: 1, moderator: true, audio: 'microphone', screenshare: true },
    { name: 'kamera', count: 1, webcam: true },
    { name: 'zuhoerer', fill: true },
  ],
  load: { mode: 'steps', startUsers: 10, stepUsers: 10, maxUsers: 35 },
};

test('Steps end exactly at the maximum', () => {
  const s = scenarioSchema.parse(base);
  assert.deepEqual(loadSteps(s).map((l) => l.usersPerMeeting), [10, 20, 30, 35]);
});

test('Load mode meetings: each step adds whole meetings of the same size', () => {
  const load = { mode: 'meetings', usersPerMeeting: 10, startMeetings: 5, stepMeetings: 5 };
  const s = scenarioSchema.parse({ ...base, meetings: 12, load });
  assert.deepEqual(loadSteps(s).map((l) => l.meetings), [5, 10, 12]);
  assert.deepEqual(validatePlan(s), []);
  const slots = buildSlots(s);
  assert.deepEqual([0, 1, 2].map((step) => slots.filter((x) => x.step === step).length), [50, 50, 20]);
  assert.ok(slots.every((x) => x.step === (x.meeting < 5 ? 0 : x.meeting < 10 ? 1 : 2)));
  assert.equal(resourceNeed(s).bots, 120);
  assert.match(validatePlan(scenarioSchema.parse({ ...base, meetings: 3, load })).join(), /startMeetings/);
  assert.match(validatePlan(scenarioSchema.parse({ ...base, meetings: 12, load: { ...load, usersPerMeeting: 1 } })).join(), /feste/i);
});

test('Seats: presenter first, fill role takes the rest, steps match', () => {
  const slots = buildSlots(scenarioSchema.parse({ ...base, meetings: 2 }));
  assert.equal(slots.length, 70);
  assert.equal(slots[0]?.role.name, 'presenter');
  assert.equal(slots[35]?.role.name, 'presenter');
  assert.equal(slots[35]?.meeting, 1);
  assert.equal(slots.filter((s) => s.meeting === 0 && s.role.fill).length, 33);
  assert.equal(slots.filter((s) => s.meeting === 0 && s.step === 0).length, 10);
  assert.equal(slots.filter((s) => s.meeting === 0 && s.step === 3).length, 5);
});

test('Plan validation finds a too small first step and a missing fill role', () => {
  const small = scenarioSchema.parse({ ...base, load: { ...base.load, startUsers: 1 } });
  assert.match(validatePlan(small).join(), /feste/i);
  const noFill = scenarioSchema.parse({
    ...base,
    roles: [{ name: 'a', count: 3 }],
    load: { mode: 'fixed', usersPerMeeting: 5 },
  });
  assert.match(validatePlan(noFill).join(), /genau 5/);
});

test('Schema: screen sharing needs a moderator, a role needs count or fill', () => {
  assert.equal(scenarioSchema.safeParse({ ...base, roles: [{ name: 'a', count: 1, screenshare: true }] }).success, false);
  assert.equal(scenarioSchema.safeParse({ ...base, roles: [{ name: 'a' }] }).success, false);
  assert.equal(scenarioSchema.safeParse({ ...base, roles: [{ name: 'a', count: 1, fill: true }] }).success, false);
});

test('Resource need', () => {
  const need = resourceNeed(scenarioSchema.parse({ ...base, meetings: 2, bot: { cpu: '1500m', memory: '2Gi' } }));
  assert.equal(need.bots, 70);
  assert.equal(need.cpu, 105);
  assert.equal(need.memoryBytes, 140 * 1024 ** 3);
  assert.equal(parseCpu('250m'), 0.25);
  assert.equal(parseBytes('1Mi'), 1024 ** 2);
});

test('Bot size per role: equal sizes share a group, the rest uses the default', () => {
  const [presenter, camera, listener] = base.roles;
  const s = scenarioSchema.parse({
    ...base, meetings: 2, bot: { cpu: '2', memory: '1Gi' },
    roles: [presenter, { ...camera, cpu: '2000m', memory: '1024Mi' }, { ...listener, cpu: '500m', memory: '512Mi' }],
  });
  assert.deepEqual(botGroups(s).map((g) => g.bots), [4, 66]);
  assert.equal(resourceNeed(s).cpu, 4 * 2 + 66 * 0.5);
  assert.equal(resourceNeed(s).memoryBytes, (4 + 33) * 1024 ** 3);
});

test('Checksum follows the BBB rule', () => {
  const expected = createHash('sha256').update('createmeetingID=a%20bgeheim').digest('hex');
  assert.equal(signQuery('create', 'meetingID=a%20b', 'geheim', 'sha256'), expected);
  const url = new BbbClient({ apiUrl: 'https://x/api/', secret: 'geheim', checksum: 'sha256' }).signedUrl('create', { meetingID: 'a b' });
  assert.equal(url, `https://x/api/create?meetingID=a%20b&checksum=${expected}`);
});

test('XML helpers', () => {
  assert.equal(xmlTag('<a><![CDATA[x]]></a>', 'a'), 'x');
  assert.equal(xmlTag('<a>y</a>', 'a'), 'y');
  assert.equal(escapeXml('a&b"'), 'a&amp;b&quot;');
});

test('Presentation as URL or embedded file', () => {
  assert.match(presentationXml({ url: 'https://x/a.pdf?b&c' }), /url="https:\/\/x\/a\.pdf\?b&amp;c"/);
  assert.match(presentationXml({ name: 'a.pdf', base64: 'QUJD' }), /<document name="a\.pdf">QUJD<\/document>/);
});

test('Join parameters per role', () => {
  const listen = joinUserdata({ name: 'a', moderator: false, audio: 'listen', muted: false, webcam: false, screenshare: false });
  assert.equal(listen['userdata-bbb_force_listen_only'], 'true');
  const mic = joinUserdata({ name: 'a', moderator: false, audio: 'microphone', muted: false, webcam: true, screenshare: false });
  assert.equal(mic['userdata-bbb_listen_only_mode'], 'false');
  assert.equal(mic['userdata-bbb_auto_share_webcam'], 'true');
  const none = joinUserdata({ name: 'a', moderator: false, audio: 'none', muted: false, webcam: false, screenshare: false });
  assert.equal(none['userdata-bbb_auto_join_audio'], 'false');
});

const sample = (over = {}) => ({
  audioPackets: 1000, audioLost: 0, videoPackets: 1000, videoLost: 0, framesDecoded: 100, freezes: 0, videoStreams: 1, connected: 2,
  jitterMs: 10, rttMs: 20, mediaPath: 'relay/tcp', cpuPct: 50, throttledPct: 0, ...over,
});
const input = (over: Partial<StepInput> = {}): StepInput => ({
  expect: { audio: true, video: true }, expectedBots: 2, failedBots: 0, lostBots: 0, joinSeconds: [5, 6], windowSeconds: 60, prometheus: [],
  samples: [{ botId: 'a', sample: sample() }, { botId: 'b', sample: sample() }], ...over,
});
const slo = sloSchema.parse({});

test('Evaluation: a healthy step passes', () => {
  const r = evaluateStep(input(), slo);
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.mediaPaths, { 'relay/tcp': 2 });
});

test('Evaluation: packet loss, freezes and a server rule are a limit', () => {
  assert.equal(evaluateStep(input({ samples: [{ botId: 'a', sample: sample({ audioLost: 100 }) }] }), slo).verdict, 'fail');
  assert.equal(evaluateStep(input({ samples: [{ botId: 'a', sample: sample({ freezes: 9 }) }] }), slo).verdict, 'fail');
  assert.equal(evaluateStep(input({ prometheus: [{ name: 'CPU', value: 95, max: 85 }] }), slo).verdict, 'fail');
});

test('Evaluation: a step without expected media does not pass', () => {
  const silent = sample({ audioPackets: 0, videoPackets: 0, framesDecoded: 0 });
  const r = evaluateStep(input({ samples: [{ botId: 'a', sample: silent }] }), slo);
  assert.equal(r.verdict, 'fail');
  assert.match(r.reasons.join(), /Audiopakete/);
  assert.match(r.reasons.join(), /Videobilder/);
});

test('Evaluation: a mismatch with the BBB API is a failure', () => {
  const r = evaluateStep(input({ bbb: { participants: 9, expectedParticipants: 10, videos: 2, expectedVideos: 3 } }), slo);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.reasons.length, 2);
});

test('Evaluation: freezes count per video stream', () => {
  const many = (botId: string) => ({ botId, sample: sample({ freezes: 10, videoStreams: 10 }) });
  const r = evaluateStep(input({ windowSeconds: 60, samples: [many('a'), many('b')] }), slo);
  assert.equal(r.freezesPerMinute, 1);
  assert.equal(r.verdict, 'pass');
});

test('Evaluation: only streams shown without a break count for freezes', () => {
  const r = evaluateStep(input({ samples: [{ botId: 'a', sample: sample({ freezes: 1, videoStreams: 5, steadyStreams: 1 }) }] }), slo);
  assert.equal(r.freezesPerMinute, 1);
});

test('Evaluation: overloaded bots make even a bad step invalid', () => {
  const r = evaluateStep(input({ samples: [{ botId: 'a', sample: sample({ cpuPct: 99, audioLost: 500 }) }] }), slo);
  assert.equal(r.verdict, 'invalid');
  assert.match(r.reasons[0] ?? '', /Bot-CPU/);
});

test('Evaluation: no pass without media values', () => {
  assert.equal(evaluateStep(input({ samples: [] }), slo).verdict, 'invalid');
});

test('Evaluation: bots without media fail the step even if others receive plenty', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ botId: `b${i}`, sample: sample(i < 30 ? { audioPackets: 0 } : {}) }));
  const receivers = samples.map(({ botId }) => ({ botId, audio: true, video: true }));
  const r = evaluateStep(input({ expectedBots: 100, samples, receivers }), slo);
  assert.equal(r.noMediaPct, 30);
  assert.equal(r.verdict, 'fail');
  assert.equal(evaluateStep(input({ expectedBots: 100, samples, receivers: receivers.map((x) => ({ ...x, audio: false })) }), slo).verdict, 'pass');
});

test('Evaluation: a missing sender is a failure, a silent BBB API alone proves no limit', () => {
  assert.match(evaluateStep(input({ missingSenders: ['presenter'] }), slo).reasons.join(), /presenter/);
  const silent = evaluateStep(input({ bbbNoAnswer: 1 }), slo);
  assert.equal(silent.verdict, 'invalid');
  assert.deepEqual(silent.voidReasons, silent.reasons);
  const both = evaluateStep(input({ bbbNoAnswer: 1, missingSenders: ['presenter'] }), slo);
  assert.equal(both.verdict, 'fail');
  assert.equal(both.reasons.length, 2);
});

test('Evaluation: an overloaded sender counts although many idle listeners surround it', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ botId: `b${i}`, sample: sample({ cpuPct: i < 2 ? 100 : 20 }) }));
  assert.equal(evaluateStep(input({ expectedBots: 100, samples }), slo).verdict, 'pass');
  const r = evaluateStep(input({ expectedBots: 100, samples, senders: ['b0', 'b1'] }), slo);
  assert.equal(r.botCpuP95Pct, 100);
  assert.equal(r.verdict, 'invalid');
});

test('Evaluation: broken bots void the step beyond the tolerated share', () => {
  assert.equal(evaluateStep(input({ expectedBots: 10, lostBots: 1, generatorFaults: 1 }), slo).verdict, 'invalid');
  assert.equal(evaluateStep(input({ expectedBots: 100, lostBots: 1, generatorFaults: 1 }), slo).verdict, 'pass');
  assert.equal(evaluateStep(input({ samples: [{ botId: 'a', sample: sample({ stalled: true }) }] }), slo).verdict, 'invalid');
  // Below the tolerated share, but the presenter: neither a pass nor a limit of BBB.
  const crashed = input({ expectedBots: 100, lostBots: 1, generatorFaults: 1, senderFaults: 1, missingSenders: ['presenter'] });
  assert.equal(evaluateStep(crashed, slo).verdict, 'invalid');
});

test('Evaluation: BBB counts tolerate the allowed join failures', () => {
  const bbb = { participants: 99, expectedParticipants: 100, videos: 1, expectedVideos: 1 };
  assert.equal(evaluateStep(input({ expectedBots: 100, failedBots: 1, bbb }), slo).verdict, 'pass');
});

test('Seats: a fill role with moderators leaves the fixed roles in place', () => {
  const s = scenarioSchema.parse({ ...base, roles: [{ name: 'mods', fill: true, moderator: true }, { name: 'cams', count: 2, webcam: true }], load: { mode: 'fixed', usersPerMeeting: 10 } });
  const slots = buildSlots(s);
  assert.equal(slots.length, 10);
  assert.equal(slots.filter((x) => x.role.name === 'cams').length, 2);
  assert.equal(slots.every((x) => x.step === 0), true);
});

test('Plan validation: one screen per meeting', () => {
  const s = scenarioSchema.parse({ ...base, roles: [{ name: 'p', count: 2, moderator: true, screenshare: true }, { name: 'z', fill: true }] });
  assert.equal(validatePlan(s).length, 1);
});

test('Heartbeats with wrong types are rejected', () => {
  const hb = { botId: 'b', state: 'joined', sample: sample() };
  assert.equal(heartbeatSchema.safeParse(hb).success, true);
  assert.equal(heartbeatSchema.safeParse({ ...hb, joinSeconds: '<img src=x>' }).success, false);
});

test('Percentile', () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([], 95), null);
});

test('i18n: both languages have the same keys and placeholders', () => {
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.de).sort());
  for (const [key, text] of Object.entries(dictionaries.de)) {
    assert.deepEqual(placeholders(dictionaries.en[key as keyof typeof dictionaries.en]), placeholders(text), key);
  }
});

test('i18n: the language is switchable and fills in values', () => {
  setLanguage('en');
  assert.equal(t('run.step', { step: 2, users: 30 }), 'Step 2: 30 users per meeting');
  setLanguage('de');
  assert.equal(t('run.step', { step: 2, users: 30 }), 'Stufe 2: 30 Nutzer pro Meeting');
});

test('Media that stops during the measurement is noticed', () => {
  const samples = Array.from({ length: 10 }, (_, bot) => Array.from({ length: 36 }, (_, i) => ({
    botId: `b${bot}`, sample: sample(bot < 3 && i > 6 ? { audioPackets: 0, framesDecoded: 0, freezes: 0 } : {}),
  }))).flat();
  const receivers = Array.from({ length: 10 }, (_, bot) => ({ botId: `b${bot}`, audio: true, video: true }));
  const r = evaluateStep(input({ samples, receivers, expectedBots: 10, windowSeconds: 180 }), slo);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.noMediaPct, 30);
});

test('A minority with bad quality does not vanish in the average', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({ botId: `b${i}`, sample: sample(i < 6 ? { audioLost: 40 } : {}) }));
  const r = evaluateStep(input({ samples, expectedBots: 100 }), slo);
  assert.ok(r.audioLossPct < slo.maxAudioLossPct);
  assert.equal(r.affectedPct, 6);
  assert.equal(r.verdict, 'fail');
});

test('If nobody can join, the step failed. A missing Prometheus value voids it', () => {
  assert.equal(evaluateStep(input({ samples: [], receivers: [], expectedBots: 5, failedBots: 5 }), slo).verdict, 'fail');
  assert.equal(evaluateStep(input({ missingRules: ['cpu'] }), slo).verdict, 'invalid');
});

test('Quantities: sizes of a scenario are checked, quotas accept every Kubernetes form', () => {
  assert.equal(scenarioSchema.safeParse({ ...base, bot: { cpu: '2Gi' } }).success, false);
  assert.equal(scenarioSchema.safeParse({ ...base, bot: { memory: '500m' } }).success, false);
  assert.deepEqual([parseCpu('2k'), parseBytes('1Ti'), parseBytes('1G')], [2000, 1024 ** 4, 1e9]);
});

test('Slow joins of throttled bots void the step, fast joins do not care', () => {
  const slow = { joinSeconds: [90, 90, 90], joinThrottledPcts: [80, 70, 5] };
  assert.equal(evaluateStep(input(slow), slo).verdict, 'invalid');
  assert.equal(evaluateStep(input({ ...slow, joinThrottledPcts: [10, 80, 5] }), slo).verdict, 'fail');
  assert.equal(evaluateStep(input({ ...slow, joinSeconds: [3, 3, 3] }), slo).verdict, 'pass');
});

test('Throttling between two cgroup readings', () => {
  const at = (periods: number, throttled: number) => ({ usageUs: 0, periods, throttled, at: 0 });
  assert.equal(throttledPct(at(100, 10), at(200, 60)), 50);
  assert.equal(throttledPct(at(100, 10), at(100, 10)), undefined);
  assert.equal(throttledPct(undefined, at(1, 1)), undefined);
});

test('Failed bots may be missing in the counts of BBB, broken ones may still be listed', () => {
  const bbb = { participants: 499, expectedParticipants: 500, videos: 19, expectedVideos: 20 };
  assert.equal(evaluateStep(input({ bbb }), slo).verdict, 'fail');
  assert.equal(evaluateStep(input({ bbb: { ...bbb, notIn: 1, videosNotIn: 1 } }), slo).verdict, 'pass');
  assert.equal(evaluateStep(input({ bbb: { ...bbb, participants: 500, videos: 21, videosGone: 1 } }), slo).verdict, 'pass');
});

test('A step fails if nobody new gets in, also among many earlier users', () => {
  const joins = (failed: number) => evaluateStep(input({ expectedBots: 610, failedBots: failed, newJoins: { bots: 10, failed } }), slo).verdict;
  assert.deepEqual([joins(10), joins(1)], ['fail', 'pass']);
});

test('A plan with too many measurements is refused before anything starts', () => {
  const plan = (holdSeconds: number) => validatePlan(scenarioSchema.parse({ name: 'x', target: 't', roles: [{ name: 'a', fill: true }], load: { mode: 'fixed', usersPerMeeting: 1000, holdSeconds } })).length;
  assert.deepEqual([plan(2500), plan(3600)], [0, 1]);
});

test('A single short hang does not void a long test, a repeated one does', () => {
  const good = input().samples[0]!.sample;
  const samples = (hangs: number) => Array.from({ length: 100 }, (_, i) => ({ botId: 'a', sample: { ...good, ...(i < hangs ? { stalled: true } : {}) } }));
  const verdict = (hangs: number) => evaluateStep(input({ samples: samples(hangs), windowSeconds: 500, senders: ['a'], receivers: undefined }), slo).verdict;
  assert.deepEqual([verdict(1), verdict(10)], ['pass', 'invalid']);
});

test('Freezes are counted per real time, also for a bot that reports less often', () => {
  const good = input().samples[0]!.sample;
  const bot = (botId: string, count: number, seconds: number, freezes: number) =>
    Array.from({ length: count }, () => ({ botId, sample: { ...good, videoStreams: 5, steadyStreams: 5, seconds, freezes } }));
  // 24 intervals of 7.5 s with 1.5625 freezes in 5 streams: 2.5 per stream and minute, allowed are 3.
  const samples = [...Array.from({ length: 9 }, (_, i) => bot(`b${i}`, 36, 5, 0)).flat(), ...bot('slow', 24, 7.5, 1.5625)];
  assert.equal(evaluateStep(input({ expectedBots: 10, samples, windowSeconds: 180, receivers: undefined }), slo).affectedPct, 0);
});

test('Config refuses addresses with a password and does not repeat it', async () => {
  const { loadConfig } = await import('../src/controller/config.ts');
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const path = `${await mkdtemp('/tmp/config-')}/c.yaml`;
  await writeFile(path, 'adminToken: 0123456789abcdef\npublicUrl: http://c\nbackend: { type: external }\nprometheusUrl: http://user:geheim@prom\ntargets: {}\n');
  assert.throws(() => loadConfig(path), (err: Error) => /must not contain/.test(err.message) && !/geheim/.test(err.message));
});

test('Small Prometheus values stay visible in the reason, a negative limit is refused', () => {
  const r = evaluateStep(input({ prometheus: [{ name: 'errors', value: 0.002, max: 0.001 }] }), slo);
  assert.ok(r.reasons.includes('errors: 0.002 > 0.001'));
  const plan = scenarioSchema.parse({ name: 'x', target: 't', roles: [{ name: 'a', fill: true }], load: { mode: 'fixed', usersPerMeeting: 5 }, slo: { prometheus: [{ name: 'a', query: 'q', max: -1 }] } });
  assert.equal(validatePlan(plan).length, 1);
});

test('Evaluation: a camera does not hide that the shared screen is gone', () => {
  const step = (screenPackets: number | undefined) => evaluateStep(input({
    samples: ['a', 'b'].map((botId) => ({ botId, sample: sample({ screenPackets }) })),
    receivers: ['a', 'b'].map((botId) => ({ botId, audio: true, video: true, screen: true })),
  }), slo);
  assert.equal(step(0).verdict, 'fail');
  assert.equal(step(0).noMediaPct, 100);
  assert.equal(step(50).verdict, 'pass');
  assert.equal(step(undefined).verdict, 'pass');
});

test('Statistics: packets of the shared screen are counted on their own', async () => {
  const { StatsCollector } = await import('../src/bot/rtcStats.ts');
  const collector = new StatsCollector();
  const stream = (track: string, packets: number) => ({ kind: 'video', packets, lost: 0, frames: packets, freezes: 0, track });
  const read = async (raw: object) => (await collector.sample({ evaluate: async () => ({ connected: 1, ...raw }) } as never)).screenPackets;
  assert.equal(await read({ streams: { a: stream('cam', 10), b: stream('screen', 5) }, screenTrack: 'screen' }), 5);
  assert.equal(await read({ streams: { a: stream('cam', 20), b: stream('screen', 5) }, screenTrack: 'screen' }), 0);
  assert.equal(await read({ streams: { a: stream('cam', 30) } }), 0);
  assert.equal(await read({ streams: { a: stream('cam', 40) }, screenTrack: 'preview' }), undefined);
});
