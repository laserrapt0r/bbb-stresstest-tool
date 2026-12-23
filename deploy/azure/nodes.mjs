// Node planning and cost estimate. Needs the build output (npm run build).
//   node deploy/azure/nodes.mjs [LOCATION]     prints a table for all files in scenarios/
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { botGroups, parseBytes, parseCpu, usersPerStep } from '../../dist/shared/plan.js';
import { scenarioSchema } from '../../dist/shared/scenario.js';

const GiB = 1024 ** 3;
const F = { family: 'standardFSv2Family', system: 'Standard_F4s_v2' };
const D = { family: 'standardDASv5Family', system: 'Standard_D4as_v5' };
/**
 * family: name of the quota in "az vm list-usage". eur: per hour in germanywestcentral, December 2026, if the price API fails.
 * reserved: kept free on each node, because AKS and the cluster services on every node need a part.
 */
export const VM_SIZES = {
  Standard_F8s_v2: { ...F, cpu: 8, memoryGiB: 16, reserved: { cpu: 1.5, memoryGiB: 4 }, eur: 0.354 },
  Standard_F16s_v2: { ...F, cpu: 16, memoryGiB: 32, reserved: { cpu: 2, memoryGiB: 5 }, eur: 0.707 },
  Standard_F32s_v2: { ...F, cpu: 32, memoryGiB: 64, reserved: { cpu: 2, memoryGiB: 6 }, eur: 1.415 },
  Standard_D16as_v5: { ...D, cpu: 16, memoryGiB: 64, reserved: { cpu: 2, memoryGiB: 5 }, eur: 0.758 },
  Standard_D32as_v5: { ...D, cpu: 32, memoryGiB: 128, reserved: { cpu: 2, memoryGiB: 6 }, eur: 1.517 },
};
const SYSTEM_EUR = 0.19;
const SYSTEM_CPU = 4;
/** max_pods is 110, and some pods belong to the cluster. */
const MAX_BOTS_PER_NODE = 95;

/** Puts each bot on the emptiest node, as Kubernetes does. */
function fits(bots, count, vm) {
  const nodes = Array.from({ length: count }, () => ({
    cpu: vm.cpu - vm.reserved.cpu, memory: (vm.memoryGiB - vm.reserved.memoryGiB) * GiB, bots: 0,
  }));
  return bots.every((bot) => {
    const node = nodes
      .filter((n) => n.cpu >= bot.cpu - 1e-9 && n.memory >= bot.memory && n.bots < MAX_BOTS_PER_NODE)
      .reduce((best, n) => (best && best.cpu >= n.cpu ? best : n), undefined);
    if (!node) return false;
    node.cpu -= bot.cpu;
    node.memory -= bot.memory;
    node.bots++;
    return true;
  });
}

/** Undefined if a bot is larger than a node. */
function nodesFor(groups, vm) {
  const bots = groups
    .flatMap((g) => Array.from({ length: g.bots }, () => ({ cpu: parseCpu(g.cpu), memory: parseBytes(g.memory) })))
    .sort((a, b) => b.cpu - a.cpu || b.memory - a.memory);
  if (!bots.every((bot) => fits([bot], 1, vm))) return undefined;
  // The order in which the pods arrive is not fixed, so both extremes have to fit.
  const reversed = [...bots].reverse();
  const cpu = bots.reduce((sum, b) => sum + b.cpu, 0);
  let count = Math.max(1, Math.ceil(cpu / (vm.cpu - vm.reserved.cpu) - 1e-9));
  while (!fits(bots, count, vm) || !fits(reversed, count, vm)) count++;
  return count;
}

/** "auto" takes the size with the fewest vCPU in total, and larger nodes if equal. */
export function planNodes(scenario, vmSize = 'auto') {
  const names = vmSize === 'auto' ? ['Standard_F32s_v2', 'Standard_F16s_v2', 'Standard_F8s_v2'] : [vmSize];
  const groups = botGroups(scenario);
  let best;
  for (const name of names) {
    const vm = VM_SIZES[name];
    if (!vm) throw new Error(`Unknown VM size ${name}. Known: auto, ${Object.keys(VM_SIZES).join(', ')}`);
    const nodes = nodesFor(groups, vm);
    if (nodes && (!best || nodes * vm.cpu < best.nodes * best.vm.cpu)) best = { name, vm, nodes };
  }
  if (!best) throw new Error('One bot is larger than a node');
  return { ...best, bots: groups.reduce((sum, g) => sum + g.bots, 0), quotaCpu: best.nodes * best.vm.cpu + SYSTEM_CPU };
}

/** Expected duration without errors. */
export function plannedMinutes(s) {
  const steps = usersPerStep(s.load);
  const joins = (steps.at(-1) * s.meetings) / s.load.joinPerSecond;
  return Math.ceil((steps.length * (s.load.holdSeconds + s.load.settleSeconds + 60) + joins) / 60);
}

/** Pay-as-you-go price per hour for Linux, without tax. */
export async function vmPrice(name, location) {
  try {
    const filter = `armRegionName eq '${location}' and armSkuName eq '${name}' and priceType eq 'Consumption' and serviceName eq 'Virtual Machines'`;
    const url = `https://prices.azure.com/api/retail/prices?currencyCode='EUR'&$filter=${encodeURIComponent(filter)}`;
    const { Items } = await (await fetch(url, { signal: AbortSignal.timeout(15_000) })).json();
    const price = Items.find((i) => !/Windows|Cloud Services/.test(i.productName) && !/Spot|Low Priority/.test(i.skuName))?.retailPrice;
    if (price) return price;
  } catch {
    // An estimate must never stop a test.
  }
  return VM_SIZES[name].eur;
}

/** Assumptions: creation, bot start, self-test and deletion. */
const OVERHEAD_MINUTES = 45;
const MBIT_PER_BOT = 1.5;

export function estimateEur(plan, minutes, price) {
  const hours = (minutes + OVERHEAD_MINUTES) / 60;
  // AKS picks larger disks for larger nodes. Cluster management and NAT gateway cost about 0.14 per hour.
  const fixed = hours * (plan.nodes * (price + (plan.vm.cpu >= 16 ? 0.09 : 0.05)) + SYSTEM_EUR + 0.03 + 0.14);
  // The NAT gateway charges per GB. Bots join step by step, so on average about 60 % of them receive.
  const gigabytes = plan.nodes + (plan.bots * 0.6 * MBIT_PER_BOT * minutes * 60) / 8000;
  return fixed + gigabytes * 0.041;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const location = process.argv[2] ?? 'germanywestcentral';
  const dir = new URL('../../scenarios/', import.meta.url);
  const prices = {};
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
    const scenario = scenarioSchema.parse(parse(readFileSync(new URL(file, dir), 'utf8')));
    const plan = planNodes(scenario);
    const minutes = plannedMinutes(scenario);
    prices[plan.name] ??= await vmPrice(plan.name, location);
    const eur = estimateEur(plan, minutes, prices[plan.name]);
    console.log(`| \`${file}\` | ${plan.bots} | ${plan.nodes} × ${plan.vm.cpu} vCPU | ${plan.quotaCpu} | ${minutes} min | ${eur < 10 ? eur.toFixed(1) : Math.round(eur)} € |`);
  }
}
