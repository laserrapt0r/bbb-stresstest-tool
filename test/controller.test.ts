import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../src/controller/config.ts';
import { criticalSender, expectedMedia, Run } from '../src/controller/runner.ts';
import { Store } from '../src/controller/store.ts';
import { Series, seriesRequestSchema } from '../src/controller/series.ts';
import { buildSlots, validatePlan } from '../src/shared/plan.ts';
import { scenarioSchema } from '../src/shared/scenario.ts';

const scenario = (name: string, users = 5) =>
  scenarioSchema.parse({ name, target: 't', roles: [{ name: 'a', fill: true }], load: { mode: 'fixed', usersPerMeeting: users } });
afterEach(() => { delete process.env.CONFIG_DEFAULTS; });

test('Store: a saved scenario replaces the template of the same name, similar names stay apart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'store-'));
  await mkdir(join(dir, 'builtin'));
  await writeFile(join(dir, 'builtin', 'x.yaml'), JSON.stringify(scenario('Vorlage A', 5)));
  const store = new Store(join(dir, 'data'), join(dir, 'builtin'));
  await store.init();
  await writeFile(join(dir, 'data', 'scenarios', 'Test__.json'), JSON.stringify(scenario('Test ä', 1))); // written by 0.3
  await store.saveScenario(scenario('Vorlage A', 9));
  await store.saveScenario(scenario('Test ä', 2));
  await store.saveScenario(scenario('Test ö', 3));
  const list = await store.listScenarios();
  const users = Object.fromEntries(list.map((e) => [e.scenario.name, e.scenario.load.mode === 'fixed' && e.scenario.load.usersPerMeeting]));
  assert.deepEqual(users, { 'Vorlage A': 9, 'Test ä': 2, 'Test ö': 3 });
  await store.deleteScenario('Vorlage A');
  assert.equal((await store.listScenarios()).find((e) => e.scenario.name === 'Vorlage A')?.builtin, true);
  assert.equal((await readdir(join(dir, 'data', 'scenarios'))).length, 2);
});

test('Config: settings of the chart fill the gaps of an own config file', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'config-')), 'config.yaml');
  await writeFile(path, 'adminToken: 0123456789abcdef\ntargets: {}\n');
  process.env.CONFIG_DEFAULTS = JSON.stringify({ publicUrl: 'http://ctl:8080', backend: { type: 'kubernetes', namespace: 'ns', image: 'chart', nodeSelector: { pool: 'x' } } });
  const config = loadConfig(path);
  assert.equal(config.publicUrl, 'http://ctl:8080');
  assert.deepEqual(config.backend.type === 'kubernetes' && config.backend.nodeSelector, { pool: 'x' });
  await writeFile(path, 'adminToken: 0123456789abcdef\ntargets: {}\nbackend: { image: own }\n');
  const own = loadConfig(path);
  assert.equal(own.backend.type === 'kubernetes' && own.backend.image, 'own');
  await writeFile(path, 'adminToken: 0123456789abcdef\ntargets: {}\nbackend: { type: external }\n');
  assert.deepEqual(loadConfig(path).backend, { type: 'external' });
});

test('Expected media: nobody hears or sees only themselves, viewers may be cut off from cameras', () => {
  const build = (createParams: Record<string, string>) => scenarioSchema.parse({
    name: 'x', target: 't', meeting: { createParams }, load: { mode: 'fixed', usersPerMeeting: 3 },
    roles: [{ name: 'speaker', count: 1, moderator: true, audio: 'microphone' }, { name: 'camera', count: 1, webcam: true }, { name: 'listener', fill: true }],
  });
  const media = (s: ReturnType<typeof build>) => { const seats = buildSlots(s); return seats.map((seat) => expectedMedia(seat, seats, s)); };
  assert.deepEqual(media(build({})), [{ audio: false, video: true, screen: false }, { audio: true, video: false, screen: false }, { audio: true, video: true, screen: false }]);
  assert.equal(media(build({ webcamsOnlyForModerator: 'true' }))[2]?.video, false);
});

test('Run: a join timeout survives later heartbeats, a late join clears it', () => {
  const target = { apiUrl: 'http://x/api', secret: 's', checksum: 'sha256' as const, description: '', ignoreTlsErrors: false, extraChromiumArgs: [] };
  const backend = { start: async () => {}, stop: async () => {}, capacity: async () => ({ ok: true, notes: [] }) };
  const run = new Run(scenario('x', 1), target, backend, async () => {}, { botStartTimeoutSeconds: 1 });
  assert.equal(run.heartbeat({ botId: 'a', state: 'idle' }).command, 'wait');
  const bot = (run as unknown as { bots: Map<string, { activated: boolean; timedOut?: boolean; state: string; error?: string }> }).bots.get('a')!;
  bot.activated = true;
  assert.equal(run.heartbeat({ botId: 'a', state: 'idle' }).command, 'join');
  assert.equal(run.heartbeat({ botId: 'a', state: 'idle' }).command, 'join'); // the first answer got lost
  assert.equal(run.heartbeat({ botId: 'a', state: 'joining' }).command, 'continue');
  Object.assign(bot, { state: 'failed', timedOut: true, error: 'timeout' });
  run.heartbeat({ botId: 'a', state: 'joining' });
  assert.equal(bot.state, 'failed');
  run.heartbeat({ botId: 'a', state: 'joined' });
  assert.deepEqual([bot.state, bot.error], ['joined', undefined]);
});

test('Run: a pod only gets a seat of its size', () => {
  const target = { apiUrl: 'http://x/api', secret: 's', checksum: 'sha256' as const, description: '', ignoreTlsErrors: false, extraChromiumArgs: [] };
  const backend = { start: async () => {}, stop: async () => {}, capacity: async () => ({ ok: true, notes: [] }) };
  const sized = scenarioSchema.parse({
    name: 'x', target: 't', load: { mode: 'fixed', usersPerMeeting: 2 },
    roles: [{ name: 'speaker', count: 1, audio: 'microphone' }, { name: 'listener', fill: true, cpu: '500m' }],
  });
  const run = new Run(sized, target, backend, async () => {}, { botStartTimeoutSeconds: 1 });
  const bots = (run as unknown as { bots: Map<string, { slot?: { role: { name: string } } }> }).bots;
  assert.equal(run.heartbeat({ botId: 'small', group: 1, state: 'idle' }).command, 'wait');
  run.heartbeat({ botId: 'surplus', group: 1, state: 'idle' });
  assert.equal(bots.get('surplus')?.slot, undefined);
  assert.equal(run.heartbeat({ botId: 'large', group: 0, state: 'idle' }).command, 'wait');
  assert.equal(bots.get('small')?.slot?.role.name, 'listener');
  assert.equal(bots.get('large')?.slot?.role.name, 'speaker');
});

test('Series: a stop during the self-test aborts, a stop during a start reaches the run', async () => {
  const request = (selfTest: boolean) => seriesRequestSchema.parse({ name: 's', scenarios: ['x'], pauseSeconds: 0, selfTest });
  const tested = new Series(request(true), [scenario('x')], {
    start: async () => { throw new Error('must not start'); },
    selfTest: async () => ({ id: 't', done: Promise.resolve().then(() => { tested.stop(); return false; }), stop: () => {} }),
  }, async () => {});
  await tested.execute();
  assert.equal(tested.record.state, 'aborted');

  let stopped = false;
  const started = new Series(request(false), [scenario('x')], {
    start: async () => { started.stop(); return { id: 'r', done: Promise.resolve('aborted' as const), stop: () => { stopped = true; } }; },
    selfTest: async () => { throw new Error('unused'); },
  }, async () => {});
  await started.execute();
  assert.equal(stopped, true);
});

test('Only senders that nobody can replace are critical', () => {
  const critical = (cameras: number) => {
    const seats = buildSlots(scenarioSchema.parse({
      name: 'x', target: 't', load: { mode: 'fixed', usersPerMeeting: cameras + 1 },
      roles: [{ name: 'host', count: 1, moderator: true, audio: 'microphone', screenshare: true }, { name: 'camera', fill: true, webcam: true }],
    }));
    return seats.filter(criticalSender(seats)).length;
  };
  assert.equal(critical(3), 4);
  assert.equal(critical(100), 1);
  const presenters = (meetings: number) => {
    const seats = buildSlots(scenarioSchema.parse({
      name: 'x', target: 't', meetings, load: { mode: 'fixed', usersPerMeeting: 3 },
      roles: [{ name: 'host', count: 1, moderator: true, screenshare: true }, { name: 'listener', fill: true }],
    }));
    return seats.filter(criticalSender(seats, 2)).length;
  };
  assert.equal(presenters(49), 49);
  assert.equal(presenters(50), 0);
});

type Inner = {
  bots: Map<string, { lastSeen: number; slot?: { id: number }; activated: boolean }>;
  openSeats: Set<number>;
  activateStep(step: number): Promise<void>;
};
const idleRun = (users: number) => new Run(
  scenario('x', users), { apiUrl: 'http://x/api', secret: 's', checksum: 'sha256', description: '', ignoreTlsErrors: false, extraChromiumArgs: [] },
  { start: async () => {}, stop: async () => {}, capacity: async () => ({ ok: true, notes: [] }) }, async () => {}, { botStartTimeoutSeconds: 1 },
);

test('Run: the replacement of a dead pod waits for its seat, a surplus bot leaves once all seats are open', async () => {
  const run = idleRun(1);
  const inner = run as unknown as Inner;
  run.heartbeat({ botId: 'a', state: 'idle' });
  // Faster than the notice of the death: it must not be sent away.
  assert.equal(run.heartbeat({ botId: 'b', state: 'idle' }).command, 'wait');
  assert.equal(inner.bots.get('b')?.slot, undefined);
  inner.bots.get('a')!.lastSeen = 0;
  run.heartbeat({ botId: 'b', state: 'idle' });
  assert.equal(inner.bots.get('b')?.slot?.id, 0);
  await inner.activateStep(0);
  assert.equal(run.heartbeat({ botId: 'b', state: 'idle' }).command, 'join');
  assert.equal(run.heartbeat({ botId: 'c', state: 'idle' }).command, 'stop');
});

test('Run: a replacement takes over even after the turn of the dead pod has come', async () => {
  const run = idleRun(1);
  const inner = run as unknown as Inner;
  run.heartbeat({ botId: 'dead', state: 'idle' });
  await inner.activateStep(0);
  assert.equal(run.heartbeat({ botId: 'new', state: 'idle' }).command, 'wait');
  inner.bots.get('dead')!.lastSeen = 0;
  assert.equal(run.heartbeat({ botId: 'new', state: 'idle' }).command, 'join');
});

test('Run: a bot that takes an open seat late joins at once', async () => {
  const run = idleRun(1);
  await (run as unknown as Inner).activateStep(0);
  assert.equal(run.heartbeat({ botId: 'late', state: 'idle' }).command, 'join');
});

test('Store: one damaged file does not hide the others', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'store-'));
  const store = new Store(dir, join(dir, 'none'));
  await store.init();
  await store.saveRun({ id: 'ok', createdAt: '2026-01-01', scenario: scenario('x'), phase: 'finished', steps: [], log: [] });
  await writeFile(join(dir, 'runs', 'empty.json'), '');
  await writeFile(join(dir, 'runs', 'null.json'), 'null');
  await writeFile(join(dir, 'scenarios', 'broken.json'), '{');
  assert.deepEqual((await store.listRuns()).map((r) => r.id), ['ok']);
  assert.deepEqual(await store.listScenarios(), []);
});

test('Scenario: a misspelled setting is an error, two rules need two names', () => {
  const base = { name: 'x', target: 't', roles: [{ name: 'a', fill: true }], load: { mode: 'fixed', usersPerMeeting: 5 } };
  assert.equal(scenarioSchema.safeParse({ ...base, slo: { maxJoinP95Second: 3 } }).success, false);
  assert.equal(scenarioSchema.safeParse({ ...base, load: { ...base.load, usersPerMeeting: 1e9 } }).success, false);
  const rule = { name: 'cpu', query: 'q', max: 1 };
  assert.equal(validatePlan(scenarioSchema.parse({ ...base, slo: { prometheus: [rule, rule] } })).length, 1);
});

test('Store: a damaged file of an old version blocks neither saving nor deleting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'store-'));
  const store = new Store(dir, join(dir, 'none'));
  await store.init();
  await writeFile(join(dir, 'scenarios', 'Test__.json'), '{broken');
  await store.saveScenario(scenario('Test ä'));
  assert.equal((await store.listScenarios()).length, 1);
  await store.deleteScenario('Test ä');
  assert.equal((await store.listScenarios()).length, 0);
});
