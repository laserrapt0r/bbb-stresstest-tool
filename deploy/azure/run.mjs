// Runs one scenario through the API of the controller and saves the reports.
//   node deploy/azure/run.mjs SCENARIO.json REPORT_DIR
//   node deploy/azure/run.mjs --collect REPORT_DIR     only saves what the controller has
// Environment: CONTROLLER_URL, ADMIN_TOKEN, MAX_MINUTES, LANGUAGE, SELF_TEST
// Exit code 0: the test gave a result, also if it found a limit. 1: no valid result.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [scenarioFile, out] = process.argv.slice(2);
const { CONTROLLER_URL = 'http://localhost:8080', ADMIN_TOKEN, MAX_MINUTES = '240', LANGUAGE = 'de', SELF_TEST = 'true' } = process.env;
const POLL_MS = Number(process.env.POLL_MS ?? 10_000);
/** The port forwarding can break and needs a moment to return. */
const MAX_SILENCE_MS = 300_000;
const STOP_GRACE_MS = 300_000;

class ApiError extends Error {}

async function call(method, path, body) {
  const res = await fetch(`${CONTROLLER_URL}${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  if (!res.ok) throw new ApiError(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 500)}`);
  return text;
}

/** Only for reading: a repeated start could begin a second test. */
async function get(path) {
  const deadline = Date.now() + MAX_SILENCE_MS;
  for (;;) {
    try {
      return await call('GET', path);
    } catch (err) {
      if (err instanceof ApiError || Date.now() > deadline) throw err;
      await sleep(3000);
    }
  }
}
const getJson = async (path) => JSON.parse(await get(path));

const printed = new Map();
async function printLog(id) {
  const run = await getJson(`/api/runs/${id}`);
  const from = printed.get(id) ?? 0;
  for (const line of run.log.slice(from)) console.log(`${line.at} [${id}] ${line.text}`);
  printed.set(id, run.log.length);
  return run;
}

/** Follows either a series (self-test, then run) or a single run. */
async function current(started) {
  if (!started.seriesId) {
    const run = await printLog(started.id);
    return { done: run.phase === 'finished', ids: [run.id], mainId: run.id };
  }
  const series = (await getJson('/api/series')).find((s) => s.id === started.seriesId);
  if (!series) throw new Error(`Series ${started.seriesId} is gone`);
  const ids = [...series.selfTestRunIds, ...series.runIds];
  for (const id of ids) await printLog(id);
  return { done: series.state !== 'running', ids, mainId: series.runIds[0], message: series.message };
}

async function save(ids) {
  for (const id of ids) {
    // The raw data first, and one failing file must not cost the others.
    let name = id;
    const keep = async (type, load) => {
      try {
        writeFileSync(join(out, `${name}.${type}`), await load());
      } catch (err) {
        console.error(`${name}.${type} is missing: ${err.message}`);
      }
    };
    await keep('json', async () => {
      const { botToken: _token, live: _live, ...record } = await getJson(`/api/runs/${id}`);
      name = record.kind === 'selftest' ? 'selftest' : 'report';
      return JSON.stringify(record, null, 2);
    });
    await keep('html', () => get(`/api/runs/${id}/report.html?lang=${LANGUAGE}`));
    await keep('csv', () => get(`/api/runs/${id}/report.csv`));
  }
}

async function summary(state) {
  const run = state.mainId ? await getJson(`/api/runs/${state.mainId}`) : undefined;
  const cell = (v) => String(v ?? '–').replace(/[|\r\n]/g, ' ');
  const lines = [
    `## ${cell(run?.scenario.name ?? 'BBB load test')}`,
    `**Outcome:** ${cell(run?.outcome ?? 'not started')}${run?.capacityUsers ? `, passed up to ${run.capacityMeetings ? `${run.capacityMeetings} meetings with ` : ''}${run.capacityUsers} users ${run.capacityMeetings ? 'each' : 'per meeting'}` : ''}`,
    ...[state.message, run?.message, run?.botErrors].filter(Boolean).map((m) => `\n${cell(m)}`),
  ];
  if (run?.steps.length) {
    lines.push('', '| Meetings | Users per meeting | Total | Result | Reasons |', '|---|---|---|---|---|');
    for (const s of run.steps) lines.push(`| ${s.meetings ?? run.scenario.meetings} | ${s.usersPerMeeting} | ${s.totalUsers} | ${s.verdict} | ${cell(s.reasons.join('; '))} |`);
  }
  const text = `${lines.join('\n')}\n`;
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  return run?.outcome === 'completed' || run?.outcome === 'limit-found';
}

async function main() {
  mkdirSync(out, { recursive: true });
  await get('/healthz');
  if (scenarioFile === '--collect') {
    await save((await getJson('/api/runs')).map((run) => run.id));
    return true;
  }
  const scenario = readFileSync(scenarioFile, 'utf8');
  const check = JSON.parse(await call('POST', '/api/preflight', scenario));
  console.log([`Preflight: ${check.need.bots} bots, ${check.need.cpu} vCPU`, ...check.problems, ...check.notes].join('\n'));
  if (!check.ok) return false;

  const started = JSON.parse(await call('POST', `/api/runs${SELF_TEST === 'true' ? '?selfTest=true' : ''}`, scenario));
  const deadline = Date.now() + Number(MAX_MINUTES) * 60_000;
  let stopped = false;
  let state = { ids: [] };
  try {
    for (;;) {
      state = await current(started);
      if (state.done) break;
      if (!stopped && Date.now() > deadline) {
        console.error(`Stopping after ${MAX_MINUTES} minutes`);
        try {
          await call('POST', started.seriesId ? `/api/series/${started.seriesId}/stop` : `/api/runs/${started.id}/stop`);
          stopped = true;
        } catch (err) {
          // The connection may be back in a moment, or the run has just ended. The next round finds out.
          console.error(err.message);
        }
      }
      if (Date.now() > deadline + STOP_GRACE_MS) throw new Error('The run did not stop in time');
      await sleep(POLL_MS);
    }
  } finally {
    await save(state.ids.length || started.seriesId ? state.ids : [started.id]);
  }
  return summary(state);
}

const ok = await main().catch((err) => {
  console.error(err);
  return false;
});
process.exit(ok ? 0 : 1);
