import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../src/controller/config.ts';
import { expectedMedia, Run } from '../src/controller/runner.ts';
import { Store } from '../src/controller/store.ts';
import { Series, seriesRequestSchema } from '../src/controller/series.ts';
import { buildSlots } from '../src/shared/plan.ts';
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
  assert.deepEqual(media(build({})), [{ audio: false, video: true }, { audio: true, video: false }, { audio: true, video: true }]);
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
  assert.equal(run.heartbeat({ botId: 'surplus', group: 1, state: 'idle' }).command, 'stop');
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
