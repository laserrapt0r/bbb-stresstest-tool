import { t } from './i18n.js';
import type { Slo } from './scenario.js';
import type { BotSample } from './protocol.js';

export interface StepInput {
  expectedBots: number;
  failedBots: number;
  lostBots: number;
  joinSeconds: number[];
  /** CPU throttling of the bots during their join. */
  joinThrottledPcts?: number[];
  samples: { botId: string; sample: BotSample }[];
  windowSeconds: number;
  prometheus: { name: string; value: number; max: number }[];
  /** Media the plan promises. Without a check, a step without any media would pass. */
  expect: { audio: boolean; video: boolean };
  /** What each joined bot must receive. Silent bots vanish from every ratio, so they are counted here. */
  receivers?: { botId: string; audio: boolean; video: boolean; screen?: boolean }[];
  /** Bots nobody can replace, e.g. the presenter. One of them failing or stuttering affects everybody. */
  senders?: string[];
  /** Roles of senders that are not in the meeting. */
  missingSenders?: string[];
  /** Prometheus rules without a value. The step cannot be judged by them. */
  missingRules?: string[];
  /** Bots that broke on their own side: browser crash, no more heartbeat. They are in neither failedBots nor lostBots. */
  generatorFaults?: number;
  /** How many of them were senders. They are few, so no share is tolerated. */
  senderFaults?: number;
  /** Meetings for which the BBB API gave no answer. */
  bbbNoAnswer?: number;
  /** Meetings that BBB could not create in this step. */
  notCreated?: number;
  /** Counts as seen by the BBB API, if available. */
  bbb?: {
    participants: number; expectedParticipants: number; videos: number; expectedVideos: number;
    /** Bots that failed because of the server. They may be missing in the counts, they are judged as failed joins. */
    notIn?: number; videosNotIn?: number;
    /** Bots that broke themselves. BBB may still list them. */
    gone?: number; videosGone?: number;
  };
  /** The joins of this step alone. Many earlier users would hide that nobody new gets in. */
  newJoins?: { bots: number; failed: number };
}

export interface StepResult {
  verdict: 'pass' | 'fail' | 'invalid';
  reasons: string[];
  /** Those of the reasons that void an invalid step. The others may only be consequences. */
  voidReasons?: string[];
  joinFailurePct: number;
  joinP95Seconds: number | null;
  audioLossPct: number;
  videoLossPct: number;
  jitterP95Ms: number | null;
  rttP95Ms: number | null;
  freezesPerMinute: number;
  audioPackets: number;
  videoPackets: number;
  framesDecoded: number;
  /** Share of joined bots that went without the audio or video they should receive, all the time or for a good part of it. */
  noMediaPct?: number;
  /** Share of bots whose own values violate a quality limit. Averages hide a minority with bad quality. */
  affectedPct?: number;
  /** Bots that broke on their own side. */
  generatorFaults?: number;
  /** What the values are based on. */
  basis?: { bots: number; samples: number; joins: number };
  botCpuP95Pct: number | null;
  botThrottledP95Pct: number | null;
  mediaPaths: Record<string, number>;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;
}

const round = (v: number) => Math.round(v * 100) / 100;
/** One decimal, as the report shows it. */
const rounded = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

type ByBot = Map<string, BotSample[]>;

const total = (samples: BotSample[], pick: (s: BotSample) => number) => samples.reduce((t, s) => t + pick(s), 0);
const lossPct = (lost: number, received: number) => (lost + received > 0 ? (lost / (lost + received)) * 100 : 0);

/** Per stream: a bot receiving 50 videos would otherwise look 50 times worse than one with a single video. */
function freezesPerStreamMinute(samples: BotSample[], intervalSeconds: number): number {
  const streamSeconds = total(samples, (s) => (s.steadyStreams ?? s.videoStreams) * (s.seconds ?? intervalSeconds));
  return streamSeconds > 0 ? (total(samples, (s) => s.freezes) / streamSeconds) * 60 : 0;
}

/** P95 over all samples, or that of the worst sender if higher: few senders vanish among many listeners. */
function loadP95(byBot: ByBot, senders: string[], pick: (s: BotSample) => number | undefined): number | null {
  const p95 = (list: BotSample[]) => percentile(list.map(pick).filter((v): v is number => v !== undefined), 95);
  const values = [p95([...byBot.values()].flat()), ...senders.map((id) => p95(byBot.get(id) ?? []))].filter((v) => v !== null);
  return values.length ? Math.max(...values) : null;
}

const MAX_SILENT_SHARE = 0.2;
const SILENT_AT_END = 3;
/** A short hang loses no counters. In a long test, it must not void hours of measurements. */
const MAX_STALLED_SHARE = 0.05;
/** Starting the browser always throttles a little. From here on at least half of the bots were slowed down for half of their join. */
const MAX_JOIN_THROTTLED_PCT = 50;

/** Silent for a fifth of the time, or silent at the end: a stream that stops leaves neither loss nor freezes behind. */
function withoutMedia(samples: BotSample[], pick: (s: BotSample) => number): boolean {
  const answered = samples.filter((s) => !s.stalled);
  if (answered.length === 0) return false;
  const silent = answered.filter((s) => pick(s) === 0).length;
  if (silent === answered.length) return true;
  const end = answered.slice(-SILENT_AT_END);
  return (silent > 1 && silent / answered.length > MAX_SILENT_SHARE) || (end.length === SILENT_AT_END && end.every((s) => pick(s) === 0));
}

/** One point of the timeline of a run. */
export interface TimelinePoint {
  /** Seconds since the start of the run. */
  t: number;
  /** Bots in the meeting. */
  bots: number;
  audioLossPct: number | null;
  videoLossPct: number | null;
  freezesPerMinute: number | null;
  rttP95Ms: number | null;
  botCpuP95Pct: number | null;
}

/** Without packets there is no loss and without a bot no quality. There, a 0 would read as a perfect value. */
export function shownQuality(s: StepResult) {
  const measured = (value: number | undefined) => (s.basis?.bots === 0 ? null : value ?? null);
  const received = (packets: number, value: number) => (packets === 0 && value === 0 ? null : measured(value));
  return {
    audioLossPct: received(s.audioPackets, s.audioLossPct),
    videoLossPct: received(s.videoPackets, s.videoLossPct),
    freezesPerMinute: received(s.videoPackets, s.freezesPerMinute),
    noMediaPct: measured(s.noMediaPct),
    affectedPct: measured(s.affectedPct),
  };
}

export function evaluateStep(input: StepInput, slo: Slo): StepResult {
  const sum = (pick: (s: BotSample) => number) => input.samples.reduce((t, x) => t + pick(x.sample), 0);
  const defined = (pick: (s: BotSample) => number | undefined) =>
    input.samples.map((x) => pick(x.sample)).filter((v): v is number => v !== undefined);

  const byBot: ByBot = new Map();
  for (const { botId, sample } of input.samples) {
    const list = byBot.get(botId);
    if (list) list.push(sample);
    else byBot.set(botId, [sample]);
  }
  const reporting = byBot.size;
  const intervalSeconds = reporting ? input.windowSeconds / (input.samples.length / reporting) : 0;
  const deaf = new Set((input.receivers ?? []).filter(({ botId, audio, video, screen }) => {
    const samples = byBot.get(botId);
    return samples && ((audio && withoutMedia(samples, (s) => s.audioPackets)) || (video && withoutMedia(samples, (s) => s.framesDecoded))
      // Unknown counts as received.
      || (screen && withoutMedia(samples, (s) => s.screenPackets ?? 1)));
  }).map((r) => r.botId));
  const affected = [...byBot].filter(([botId, samples]) =>
    deaf.has(botId)
    || lossPct(total(samples, (s) => s.audioLost), total(samples, (s) => s.audioPackets)) > slo.maxAudioLossPct
    || lossPct(total(samples, (s) => s.videoLost), total(samples, (s) => s.videoPackets)) > slo.maxVideoLossPct
    || freezesPerStreamMinute(samples, intervalSeconds) > slo.maxFreezesPerMinute).length;

  const mediaPaths: Record<string, number> = {};
  const latest = new Map(input.samples.map((x) => [x.botId, x.sample.mediaPath]));
  for (const path of latest.values()) if (path) mediaPaths[path] = (mediaPaths[path] ?? 0) + 1;

  const result: StepResult = {
    verdict: 'pass',
    reasons: [],
    joinFailurePct: round(input.expectedBots ? ((input.failedBots + input.lostBots) / input.expectedBots) * 100 : 0),
    joinP95Seconds: rounded(percentile(input.joinSeconds, 95)),
    audioLossPct: round(lossPct(sum((s) => s.audioLost), sum((s) => s.audioPackets))),
    videoLossPct: round(lossPct(sum((s) => s.videoLost), sum((s) => s.videoPackets))),
    jitterP95Ms: rounded(percentile(defined((s) => s.jitterMs), 95)),
    rttP95Ms: rounded(percentile(defined((s) => s.rttMs), 95)),
    freezesPerMinute: round(freezesPerStreamMinute(input.samples.map((x) => x.sample), intervalSeconds)),
    audioPackets: sum((s) => s.audioPackets),
    videoPackets: sum((s) => s.videoPackets),
    framesDecoded: sum((s) => s.framesDecoded),
    noMediaPct: input.receivers?.length ? round((deaf.size / input.receivers.length) * 100) : 0,
    affectedPct: reporting ? round((affected / reporting) * 100) : 0,
    ...(input.generatorFaults ? { generatorFaults: input.generatorFaults } : {}),
    basis: { bots: reporting, samples: input.samples.length, joins: input.joinSeconds.length },
    botCpuP95Pct: loadP95(byBot, input.senders ?? [], (s) => s.cpuPct),
    botThrottledP95Pct: loadP95(byBot, input.senders ?? [], (s) => s.throttledPct),
    mediaPaths,
  };

  const limits: [string, number | null, number][] = [
    [t('slo.joinFailure'), result.joinFailurePct, slo.maxJoinFailurePct],
    [t('slo.joinP95'), result.joinP95Seconds, slo.maxJoinP95Seconds],
    [t('slo.audioLoss'), result.audioLossPct, slo.maxAudioLossPct],
    [t('slo.videoLoss'), result.videoLossPct, slo.maxVideoLossPct],
    [t('slo.jitter'), result.jitterP95Ms, slo.maxJitterMs],
    [t('slo.rtt'), result.rttP95Ms, slo.maxRttMs],
    [t('slo.freezes'), result.freezesPerMinute, slo.maxFreezesPerMinute],
    [t('slo.noMedia'), result.noMediaPct ?? 0, slo.maxNoMediaPct],
    [t('slo.affected'), result.affectedPct ?? 0, slo.maxAffectedPct],
  ];
  for (const [name, value, max] of limits) {
    if (value !== null && value > max) result.reasons.push(`${name}: ${value} > ${max}`);
  }
  for (const rule of input.prometheus) {
    if (rule.value > rule.max) result.reasons.push(`${rule.name}: ${Number(rule.value.toPrecision(6))} > ${rule.max}`);
  }
  if (input.expect.audio && result.audioPackets === 0) result.reasons.push(t('slo.noAudio'));
  if (input.expect.video && result.framesDecoded === 0) result.reasons.push(t('slo.noVideo'));
  // One failed join must not decide a small step.
  const { bots: newBots, failed: newFailed } = input.newJoins ?? { bots: 0, failed: 0 };
  const newJoinsFail = newFailed > 1 && (newFailed / newBots) * 100 > slo.maxJoinFailurePct;
  if (newJoinsFail && result.joinFailurePct <= slo.maxJoinFailurePct) result.reasons.push(t('slo.newJoins', { failed: newFailed, bots: newBots }));
  if (input.missingSenders?.length) result.reasons.push(t('slo.missingSenders', { roles: [...new Set(input.missingSenders)].join(', ') }));
  if (input.notCreated) result.reasons.push(t('slo.notCreated', { count: input.notCreated }));
  if (input.bbb) {
    const { participants, expectedParticipants, videos, expectedVideos } = input.bbb;
    // Bots within the allowed join failures are already accounted for.
    const off = (actual: number, expected: number, fewer = 0, more = 0) => {
      const tolerance = Math.floor((expected * slo.maxJoinFailurePct) / 100);
      return actual < expected - Math.max(tolerance, fewer) || actual > expected + Math.max(tolerance, more);
    };
    if (off(participants, expectedParticipants, input.bbb.notIn, input.bbb.gone)) {
      result.reasons.push(t('slo.bbbParticipants', { actual: participants, expected: expectedParticipants }));
    }
    if (off(videos, expectedVideos, input.bbb.videosNotIn, input.bbb.videosGone)) result.reasons.push(t('slo.bbbCameras', { actual: videos, expected: expectedVideos }));
  }
  const noAnswer = input.bbbNoAnswer ? [t('slo.bbbNoAnswer', { count: input.bbbNoAnswer })] : [];
  // On its own, a silent API proves no limit: all users were fine. It only leaves the counts unchecked.
  const onlyNoAnswer = noAnswer.length > 0 && result.reasons.length === 0;
  if (!onlyNoAnswer) result.reasons.push(...noAnswer);
  if (result.reasons.length) result.verdict = 'fail';

  // Checked last on purpose: an overloaded generator voids any finding about the server.
  const invalid: string[] = onlyNoAnswer ? noAnswer : [];
  if ((result.botCpuP95Pct ?? 0) > slo.maxBotCpuPct) {
    invalid.push(t('slo.botCpu', { value: result.botCpuP95Pct ?? 0, max: slo.maxBotCpuPct }));
  }
  if ((result.botThrottledP95Pct ?? 0) > slo.maxBotThrottledPct) {
    invalid.push(t('slo.botThrottled', { value: result.botThrottledP95Pct ?? 0, max: slo.maxBotThrottledPct }));
  }
  // Throttled bots join slowly themselves. That only matters if the joins broke a limit: a pass stays a pass.
  const joinsTooSlow = (result.joinP95Seconds ?? 0) > slo.maxJoinP95Seconds || result.joinFailurePct > slo.maxJoinFailurePct || newJoinsFail;
  const joinThrottled = percentile(input.joinThrottledPcts ?? [], 50) ?? 0;
  if (joinsTooSlow && joinThrottled > MAX_JOIN_THROTTLED_PCT) invalid.push(t('slo.joinThrottled', { value: joinThrottled }));
  // A single crashed pod among hundreds is tolerated like a failed join.
  const faults = input.generatorFaults ?? 0;
  const tolerated = (input.expectedBots * slo.maxJoinFailurePct) / 100;
  if (faults > tolerated || input.senderFaults) invalid.push(t('slo.generatorFaults', { count: faults }));
  const stalled = new Set([...byBot].filter(([, samples]) => samples.filter((s) => s.stalled).length / samples.length > MAX_STALLED_SHARE).map(([botId]) => botId));
  if (stalled.size > tolerated || input.senders?.some((id) => stalled.has(id))) invalid.push(t('slo.stalled', { count: stalled.size }));
  // If nobody got in, the joins failed and not the measurement.
  const joined = input.receivers?.length ?? input.expectedBots - input.failedBots - input.lostBots;
  if (joined > 0 && reporting === 0) invalid.push(t('slo.noSamples'));
  if (input.missingRules?.length) invalid.push(t('slo.missingRules', { rules: input.missingRules.join(', ') }));
  if (invalid.length) {
    result.verdict = 'invalid';
    result.voidReasons = invalid;
    result.reasons.unshift(...invalid);
  }
  return result;
}
