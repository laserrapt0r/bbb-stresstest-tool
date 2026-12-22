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

  async listRuns(): Promise<RunRecord[]> {
    const dir = join(this.dataDir, 'runs');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    const runs = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), 'utf8')) as RunRecord));
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  saveSeries(series: SeriesRecord): Promise<void> {
    return this.writeJson(join(this.dataDir, 'series', `${series.id}.json`), series);
  }

  async listSeries(): Promise<SeriesRecord[]> {
    const dir = join(this.dataDir, 'series');
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    const series = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), 'utf8')) as SeriesRecord));
    return series.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listScenarios(): Promise<{ scenario: Scenario; builtin: boolean }[]> {
    const result: { scenario: Scenario; builtin: boolean }[] = [];
    const builtin = await readdir(this.builtinDir).catch(() => [] as string[]);
    for (const f of builtin.filter((name) => name.endsWith('.yaml'))) {
      const scenario = scenarioSchema.parse(parse(await readFile(join(this.builtinDir, f), 'utf8')));
      result.push({ scenario, builtin: true });
    }
    const dir = join(this.dataDir, 'scenarios');
    for (const f of await readdir(dir)) {
      if (!f.endsWith('.json')) continue;
      const scenario = scenarioSchema.parse(JSON.parse(await readFile(join(dir, f), 'utf8')));
      result.push({ scenario, builtin: false });
    }
    // A saved scenario replaces the template of the same name, so everybody finds the same one by name.
    const saved = new Set(result.filter((r) => !r.builtin).map((r) => r.scenario.name));
    return result.filter((r) => !r.builtin || !saved.has(r.scenario.name));
  }

  /** Files from before 0.4 have no hash in their name. */
  private async removeLegacy(name: string): Promise<void> {
    if (safeName(name) === name) return;
    const path = join(this.dataDir, 'scenarios', `${legacyName(name)}.json`);
    const content = await readFile(path, 'utf8').catch(() => undefined);
    if (content && (JSON.parse(content) as Scenario).name === name) await rm(path, { force: true });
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
