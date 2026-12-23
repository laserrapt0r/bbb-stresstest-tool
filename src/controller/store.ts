import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { scenarioSchema, type Scenario } from '../shared/scenario.js';
import type { RunRecord } from './runner.js';
import type { SeriesRecord } from './series.js';

const legacyName = (name: string) => name.replace(/[^a-zA-Z0-9._-]/g, '_');

/** The hash keeps names apart that only differ in replaced characters, e.g. "Test ä" and "Test ö". */
function safeName(name: string): string {
  const safe = legacyName(name);
  return safe === name ? name : `${safe}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

/** One file that no longer matches the schema must not hide all the others. */
function readScenario(file: string, content: unknown): Scenario | undefined {
  const parsed = scenarioSchema.safeParse(content);
  if (!parsed.success) console.error(`${file}: ${parsed.error.message}`);
  return parsed.data;
}

/** One damaged file, e.g. after a full disk, must not keep the controller from starting. */
async function readAll<T>(dir: string, suffix: string, read: (text: string) => T): Promise<{ file: string; content: T }[]> {
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(suffix));
  const entries = await Promise.all(files.map(async (file) => {
    try {
      return [{ file, content: read(await readFile(join(dir, file), 'utf8')) }];
    } catch (err) {
      console.error(`${join(dir, file)}: ${String(err)}`);
      return [];
    }
  }));
  return entries.flat();
}

const readRecords = async <T extends { createdAt: string }>(dir: string): Promise<T[]> =>
  (await readAll(dir, '.json', (text) => {
    const record = JSON.parse(text) as T;
    if (typeof record?.createdAt !== 'string') throw new Error('not a record');
    return record;
  })).map((e) => e.content).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** Plain files on one PVC: a single controller replica and few writes need no database. */
export class Store {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    private readonly dataDir: string,
    private readonly builtinDir: string,
  ) {}

  async init(): Promise<void> {
    await mkdir(join(this.dataDir, 'runs'), { recursive: true });
    await mkdir(join(this.dataDir, 'scenarios'), { recursive: true });
    await mkdir(join(this.dataDir, 'series'), { recursive: true });
  }

  /** Writes of one file run one after the other: a run saves itself from several places. */
  private writeJson(path: string, value: unknown): Promise<void> {
    const json = JSON.stringify(value, null, 2);
    const write = async () => {
      await writeFile(`${path}.tmp`, json);
      await rename(`${path}.tmp`, path);
    };
    const queued = (this.writes.get(path) ?? Promise.resolve()).then(write, write);
    this.writes.set(path, queued);
    return queued;
  }

  saveRun(run: RunRecord): Promise<void> {
    return this.writeJson(join(this.dataDir, 'runs', `${run.id}.json`), run);
  }

  listRuns(): Promise<RunRecord[]> {
    return readRecords<RunRecord>(join(this.dataDir, 'runs'));
  }

  saveSeries(series: SeriesRecord): Promise<void> {
    return this.writeJson(join(this.dataDir, 'series', `${series.id}.json`), series);
  }

  listSeries(): Promise<SeriesRecord[]> {
    return readRecords<SeriesRecord>(join(this.dataDir, 'series'));
  }

  async listScenarios(): Promise<{ scenario: Scenario; builtin: boolean }[]> {
    const result: { scenario: Scenario; builtin: boolean }[] = [];
    const builtin = await readAll(this.builtinDir, '.yaml', (text): unknown => parse(text));
    const saved = await readAll(join(this.dataDir, 'scenarios'), '.json', (text): unknown => JSON.parse(text));
    for (const [entries, isBuiltin] of [[builtin, true], [saved, false]] as const) {
      for (const { file, content } of entries) {
        const scenario = readScenario(file, content);
        if (scenario) result.push({ scenario, builtin: isBuiltin });
      }
    }
    // A saved scenario replaces the template of the same name, so everybody finds the same one by name.
    const names = new Set(result.filter((r) => !r.builtin).map((r) => r.scenario.name));
    return result.filter((r) => !r.builtin || !names.has(r.scenario.name));
  }

  /** Files from before 0.4 have no hash in their name. */
  private async removeLegacy(name: string): Promise<void> {
    if (safeName(name) === name) return;
    const path = join(this.dataDir, 'scenarios', `${legacyName(name)}.json`);
    // Missing or damaged: nothing that belongs to this name.
    const old = await readFile(path, 'utf8').then((text) => JSON.parse(text) as Scenario | null).catch(() => undefined);
    if (old?.name === name) await rm(path, { force: true });
  }

  async saveScenario(s: Scenario): Promise<void> {
    await this.writeJson(join(this.dataDir, 'scenarios', `${safeName(s.name)}.json`), s);
    await this.removeLegacy(s.name);
  }

  async deleteScenario(name: string): Promise<void> {
    await this.removeLegacy(name);
    await rm(join(this.dataDir, 'scenarios', `${safeName(name)}.json`), { force: true });
  }
}
