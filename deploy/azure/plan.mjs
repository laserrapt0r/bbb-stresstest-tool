// Checks a scenario and calculates the Azure nodes for it, before anything costs money.
// Needs the build output (npm run build).
//   node deploy/azure/plan.mjs SCENARIO.yaml OUT_DIR
// Environment: VM_SIZE (default auto), LOCATION, MAX_MINUTES, LANGUAGE, BBB_API_URL, BBB_SECRET, BBB_CHECKSUM, IMAGE_CONTROLLER, IMAGE_BOT
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { BbbClient } from '../../dist/shared/bbbApi.js';
import { validatePlan } from '../../dist/shared/plan.js';
import { scenarioSchema } from '../../dist/shared/scenario.js';
import { estimateEur, plannedMinutes, planNodes, vmPrice } from './nodes.mjs';

const TARGET = 'bbb';
/** A wrong address or secret would only show up in the self-test, after the whole cluster was created. */
async function checkBbb({ BBB_API_URL: apiUrl, BBB_SECRET: secret, BBB_CHECKSUM: checksum }) {
  if (!/^https?:\/\/[^/]+\/.*api\/?$/.test(apiUrl)) throw new Error('BBB_API_URL must look like https://HOST/bigbluebutton/api');
  if (checksum && !['sha1', 'sha256', 'sha384', 'sha512'].includes(checksum)) throw new Error('BBB_CHECKSUM must be sha1, sha256, sha384 or sha512');
  let answer;
  try {
    const url = new BbbClient({ apiUrl, secret, checksum: checksum || 'sha256' }).signedUrl('getMeetings', {});
    answer = await (await fetch(url, { signal: AbortSignal.timeout(30_000) })).text();
  } catch (err) {
    // Without the message of fetch: it could contain the signed address.
    throw new Error(`BBB cannot be reached: ${err.cause?.code ?? err.name}`);
  }
  if (!answer.includes('<returncode>SUCCESS</returncode>')) {
    throw new Error(`BBB rejects the request: ${/<messageKey>(\w+)<\/messageKey>/.exec(answer)?.[1] ?? 'unexpected answer'}`);
  }
}

async function main() {
  const [file, out] = process.argv.slice(2);
  const env = process.env;
  for (const name of ['BBB_API_URL', 'BBB_SECRET', 'IMAGE_CONTROLLER', 'IMAGE_BOT']) {
    if (!env[name]) throw new Error(`${name} is missing`);
  }
  const scenario = scenarioSchema.parse({ ...parse(readFileSync(file, 'utf8')), target: TARGET });
  const problems = validatePlan(scenario);
  // The cluster is new and has no Prometheus that could know the BBB server.
  if (scenario.slo.prometheus.length) problems.push('Prometheus rules (slo.prometheus) do not work in the Azure test, remove them from the scenario');
  if (problems.length) throw new Error(problems.join('; '));

  const maxMinutes = Number(env.MAX_MINUTES || 240);
  const minutes = plannedMinutes(scenario);
  if (!(maxMinutes > 0)) throw new Error('MAX_MINUTES must be a positive number');
  if (minutes + 15 > maxMinutes) throw new Error(`The test needs about ${minutes + 15} minutes, but only ${maxMinutes} are allowed`);

  await checkBbb(env);
  const plan = planNodes(scenario, env.VM_SIZE || 'auto');
  const cost = estimateEur(plan, minutes, await vmPrice(plan.name, env.LOCATION || 'germanywestcentral'));
  const adminToken = randomBytes(24).toString('hex');
  if (env.GITHUB_ACTIONS) console.log(`::add-mask::${adminToken}`);

  const pool = { 'bbb-stress/pool': 'bots' };
  const values = {
    image: { controller: env.IMAGE_CONTROLLER, bot: env.IMAGE_BOT, pullSecrets: ['registry'] },
    config: {
      adminToken,
      language: env.LANGUAGE === 'en' ? 'en' : 'de',
      maxBotsPerRun: Math.max(plan.bots, 2),
      botStartTimeoutSeconds: 1200,
      targets: { [TARGET]: { apiUrl: env.BBB_API_URL, secret: env.BBB_SECRET, checksum: env.BBB_CHECKSUM || 'sha256' } },
    },
    bots: {
      nodeSelector: pool,
      tolerations: [{ key: 'bbb-stress/pool', operator: 'Equal', value: 'bots', effect: 'NoSchedule' }],
    },
    controller: { resources: { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '2', memory: '2Gi' } } },
  };
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const secret = { mode: 0o600 };
  writeFileSync(join(out, 'scenario.json'), JSON.stringify(scenario));
  writeFileSync(join(out, 'values.json'), JSON.stringify(values), secret); // JSON is valid YAML for Helm
  writeFileSync(join(out, 'admin-token'), adminToken, secret);

  const outputs = {
    nodes: plan.nodes,
    bot_vm_size: plan.name,
    system_vm_size: plan.vm.system,
    quota_family: plan.vm.family,
    quota_cpu: plan.quotaCpu,
    expires: Math.floor(Date.now() / 1000) + (maxMinutes + 180) * 60,
  };
  const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join('\n');
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${lines}\n`);
  const text = `${scenario.name}: ${plan.bots} bots on ${plan.nodes} × ${plan.name}, about ${minutes} minutes of testing, estimated Azure costs ${cost.toFixed(2)} EUR`;
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
  console.log(`${text}\n${lines}`);
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
