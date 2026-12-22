import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { loadConfig } from '../src/controller/config.ts';
import { expectedMedia } from '../src/controller/runner.ts';
import { Store } from '../src/controller/store.ts';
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
