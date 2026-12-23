import { t } from './i18n.js';
import type { Role, Scenario } from './scenario.js';

export interface Slot {
  id: number;
  meeting: number;
  /** Position inside the meeting, also the join order. */
  seat: number;
  /** Index of the load step that activates this seat. */
  step: number;
  role: Role;
}

export interface LoadStep {
  usersPerMeeting: number;
  meetings: number;
}

function upTo(start: number, step: number, max: number): number[] {
  const values: number[] = [];
  for (let n = start; n <= max; n += step) values.push(n);
  if (values.at(-1) !== max) values.push(max);
  return values;
}

/** Either the meetings grow or their number does. The last step is always the full load. */
export function loadSteps({ load, meetings }: Pick<Scenario, 'load' | 'meetings'>): LoadStep[] {
  if (load.mode === 'steps') return upTo(load.startUsers, load.stepUsers, load.maxUsers).map((usersPerMeeting) => ({ usersPerMeeting, meetings }));
  const { usersPerMeeting } = load;
  if (load.mode === 'fixed') return [{ usersPerMeeting, meetings }];
  return upTo(load.startMeetings, load.stepMeetings, meetings).map((n) => ({ usersPerMeeting, meetings: n }));
}

/** Users in one meeting at full load. */
export const fullMeeting = (s: Scenario): number => loadSteps(s).at(-1)!.usersPerMeeting;

/** About 220 bytes each, kept in memory until the end of a step. The chart gives the controller 512 MiB, half of it as heap. */
const MAX_SAMPLES_PER_STEP = 500_000;
const SAMPLE_SECONDS = 5;

export function validatePlan(s: Scenario): string[] {
  const errors: string[] = [];
  const names = s.slo.prometheus.map((r) => r.name);
  if (new Set(names).size < names.length) errors.push(t('plan.ruleNames'));
  if (s.slo.prometheus.some((r) => r.max < 0)) errors.push(t('plan.negativeRule'));
  const fixed = s.roles.reduce((sum, r) => sum + (r.count ?? 0), 0);
  const fills = s.roles.filter((r) => r.fill).length;
  const first = loadSteps(s)[0]!.usersPerMeeting;
  const last = fullMeeting(s);

  const bots = last * s.meetings;
  if ((bots * s.load.holdSeconds) / SAMPLE_SECONDS > MAX_SAMPLES_PER_STEP) {
    errors.push(t('api.tooManySamples', { seconds: Math.floor((MAX_SAMPLES_PER_STEP * SAMPLE_SECONDS) / bots) }));
  }
  if (fills > 1) errors.push(t('plan.oneFill'));
  if (first < fixed) errors.push(t('plan.firstStep', { first, fixed }));
  if (fills === 0 && last !== fixed) {
    errors.push(t('plan.noFill', { last, fixed }));
  }
  if (s.load.mode === 'steps' && s.load.startUsers > s.load.maxUsers) {
    errors.push(t('plan.startMax'));
  }
  if (s.load.mode === 'meetings' && s.load.startMeetings > s.meetings) errors.push(t('plan.startMeetings'));
  // BBB has one presenter per meeting, and only the presenter can share the screen.
  const screens = s.roles.filter((r) => r.screenshare);
  if (screens.length > 1 || screens.some((r) => r.fill || (r.count ?? 0) > 1)) errors.push(t('plan.oneScreen'));
  return errors;
}

/** Fixed roles come first: the fill role takes the rest. Among them the presenter is the first moderator in the room. */
export function buildSlots(s: Scenario): Slot[] {
  const steps = loadSteps(s);
  const maxUsers = fullMeeting(s);
  const ordered = [...s.roles].sort((a, b) => {
    if (Boolean(a.fill) !== Boolean(b.fill)) return a.fill ? 1 : -1;
    if (a.screenshare !== b.screenshare) return a.screenshare ? -1 : 1;
    return Number(b.moderator) - Number(a.moderator);
  });

  const seats: Role[] = [];
  for (const role of ordered) {
    const n = role.fill ? maxUsers - seats.length : (role.count ?? 0);
    for (let i = 0; i < n; i++) seats.push(role);
  }

  const slots: Slot[] = [];
  for (let meeting = 0; meeting < s.meetings; meeting++) {
    seats.forEach((role, seat) => {
      const step = steps.findIndex((l) => seat < l.usersPerMeeting && meeting < l.meetings);
      slots.push({ id: slots.length, meeting, seat, step, role });
    });
  }
  return slots;
}

/** Kubernetes quantities. Quotas may come back in any of these forms. */
export function parseBytes(q: string): number {
  const m = /^(\d+(?:\.\d+)?)([KMGTPE]i|[kKMGTPE]|m)?$/.exec(q);
  if (!m) throw new Error(t('plan.badQuantity', { value: q }));
  const unit = m[2] ?? '';
  if (unit === 'm') return Number(m[1]) / 1000;
  const power = unit ? 'KMGTPE'.indexOf(unit[0]!.toUpperCase()) + 1 : 0;
  return Number(m[1]) * (unit.endsWith('i') ? 1024 : 1000) ** power;
}

export const parseCpu = parseBytes;

/** Bots of the same size. Each group becomes a job of its own, because all pods of a job are equal. */
export interface BotGroup {
  cpu: string;
  memory: string;
  bots: number;
}

export function roleSize(s: Scenario, role: Role): { cpu: string; memory: string } {
  return { cpu: role.cpu ?? s.bot.cpu, memory: role.memory ?? s.bot.memory };
}

const sameSize = (a: { cpu: string; memory: string }, b: { cpu: string; memory: string }) =>
  parseCpu(a.cpu) === parseCpu(b.cpu) && parseBytes(a.memory) === parseBytes(b.memory);

/** The order only depends on the scenario, so the index identifies a group in the controller and in its bots. */
export function botGroups(s: Scenario): BotGroup[] {
  const maxUsers = fullMeeting(s);
  const fixed = s.roles.reduce((sum, r) => sum + (r.count ?? 0), 0);
  const groups: BotGroup[] = [];
  for (const role of s.roles) {
    const bots = (role.fill ? Math.max(0, maxUsers - fixed) : (role.count ?? 0)) * s.meetings;
    if (bots === 0) continue;
    const size = roleSize(s, role);
    const group = groups.find((g) => sameSize(g, size));
    if (group) group.bots += bots;
    else groups.push({ ...size, bots });
  }
  return groups;
}

export function groupOf(s: Scenario, groups: BotGroup[], role: Role): number {
  const size = roleSize(s, role);
  return groups.findIndex((g) => sameSize(g, size));
}

/** Users of a role in one full meeting. */
export function usersOfRole(s: Scenario, role: Role): number {
  if (!role.fill) return role.count ?? 0;
  return Math.max(0, fullMeeting(s) - s.roles.reduce((sum, r) => sum + (r.count ?? 0), 0));
}

export function resourceNeed(s: Scenario) {
  const groups = botGroups(s);
  return {
    bots: fullMeeting(s) * s.meetings,
    cpu: groups.reduce((sum, g) => sum + g.bots * parseCpu(g.cpu), 0),
    memoryBytes: groups.reduce((sum, g) => sum + g.bots * parseBytes(g.memory), 0),
    groups,
  };
}
