import { t } from './i18n.js';
import type { Slo } from './scenario.js';
import type { BotSample } from './protocol.js';

export interface StepInput {
  expectedBots: number;
  failedBots: number;
  lostBots: number;
  joinSeconds: number[];
  samples: { botId: string; sample: BotSample }[];
  windowSeconds: number;
  prometheus: { name: string; value: number; max: number }[];
  /** Media the plan promises. Without a check, a step without any media would pass. */
  expect: { audio: boolean; video: boolean };
  /** What each joined bot must receive. Silent bots vanish from every ratio, so they are counted here. */
  receivers?: { botId: string; audio: boolean; video: boolean }[];
  /** Bots that send camera, screen or voice. One of them failing or stuttering affects everybody. */
  senders?: string[];
  /** Roles of senders that are not in the meeting. */
  missingSenders?: string[];
  /** Bots that broke on their own side: browser crash, no more heartbeat. */
  generatorFaults?: number;
  /** How many of them were senders. They are few, so no share is tolerated. */
  senderFaults?: number;
  /** Meetings for which the BBB API gave no answer. */
  bbbNoAnswer?: number;
  /** Counts as seen by the BBB API, if available. */
  bbb?: { participants: number; expectedParticipants: number; videos: number; expectedVideos: number };
}

export interface StepResult {
  verdict: 'pass' | 'fail' | 'invalid';
  reasons: string[];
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
  /** Share of joined bots that received none of the audio or video they should. */
  noMediaPct?: number;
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

/** Per stream: a bot receiving 50 videos would otherwise look 50 times worse than one with a single video. */
function freezesPerStreamMinute({ samples, windowSeconds }: StepInput): number {
  const streamIntervals = samples.reduce((t, x) => t + (x.sample.steadyStreams ?? x.sample.videoStreams), 0);
  if (streamIntervals === 0 || windowSeconds === 0) return 0;
  const intervalSeconds = windowSeconds / (samples.length / new Set(samples.map((x) => x.botId)).size);
  const freezes = samples.reduce((t, x) => t + x.sample.freezes, 0);
  return round((freezes / streamIntervals) * (60 / intervalSeconds));
}

/** P95 over all samples, or that of the worst sender if higher: few senders vanish among many listeners. */
function loadP95({ samples, senders = [] }: StepInput, pick: (s: BotSample) => number | undefined): number | null {
  const p95 = (list: StepInput['samples']) =>
    percentile(list.map((x) => pick(x.sample)).filter((v): v is number => v !== undefined), 95);
  const values = [p95(samples), ...senders.map((id) => p95(samples.filter((x) => x.botId === id)))].filter((v) => v !== null);
  return values.length ? Math.max(...values) : null;
}

/** Bots that sent samples all along without the media they should receive. */
function botsWithoutMedia({ samples, receivers = [] }: StepInput): number {
  const totals = new Map<string, { audio: number; video: number }>();
  for (const { botId, sample } of samples) {
    if (sample.stalled) continue;
    const total = totals.get(botId) ?? { audio: 0, video: 0 };
    totals.set(botId, { audio: total.audio + sample.audioPackets, video: total.video + sample.framesDecoded });
  }
  return receivers.filter((r) => {
    const got = totals.get(r.botId);
    return got && ((r.audio && got.audio === 0) || (r.video && got.video === 0));
  }).length;
}

export function evaluateStep(input: StepInput, slo: Slo): StepResult {
  const sum = (pick: (s: BotSample) => number) => input.samples.reduce((t, x) => t + pick(x.sample), 0);
  const defined = (pick: (s: BotSample) => number | undefined) =>
    input.samples.map((x) => pick(x.sample)).filter((v): v is number => v !== undefined);
  const lossPct = (lost: number, received: number) => (lost + received > 0 ? (lost / (lost + received)) * 100 : 0);

  const mediaPaths: Record<string, number> = {};
  const latest = new Map(input.samples.map((x) => [x.botId, x.sample.mediaPath]));
  for (const path of latest.values()) if (path) mediaPaths[path] = (mediaPaths[path] ?? 0) + 1;

  const reporting = new Set(input.samples.map((x) => x.botId)).size;
  const result: StepResult = {
    verdict: 'pass',
    reasons: [],
    joinFailurePct: round(input.expectedBots ? ((input.failedBots + input.lostBots) / input.expectedBots) * 100 : 0),
    joinP95Seconds: percentile(input.joinSeconds, 95),
    audioLossPct: round(lossPct(sum((s) => s.audioLost), sum((s) => s.audioPackets))),
    videoLossPct: round(lossPct(sum((s) => s.videoLost), sum((s) => s.videoPackets))),
    jitterP95Ms: percentile(defined((s) => s.jitterMs), 95),
    rttP95Ms: percentile(defined((s) => s.rttMs), 95),
    freezesPerMinute: freezesPerStreamMinute(input),
    audioPackets: sum((s) => s.audioPackets),
    videoPackets: sum((s) => s.videoPackets),
    framesDecoded: sum((s) => s.framesDecoded),
    noMediaPct: input.receivers?.length ? round((botsWithoutMedia(input) / input.receivers.length) * 100) : 0,
    botCpuP95Pct: loadP95(input, (s) => s.cpuPct),
    botThrottledP95Pct: loadP95(input, (s) => s.throttledPct),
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
  ];
  for (const [name, value, max] of limits) {
    if (value !== null && value > max) result.reasons.push(`${name}: ${value} > ${max}`);
  }
  for (const rule of input.prometheus) {
    if (rule.value > rule.max) result.reasons.push(`${rule.name}: ${round(rule.value)} > ${rule.max}`);
  }
  if (input.expect.audio && result.audioPackets === 0) result.reasons.push(t('slo.noAudio'));
  if (input.expect.video && result.framesDecoded === 0) result.reasons.push(t('slo.noVideo'));
  if (input.missingSenders?.length) result.reasons.push(t('slo.missingSenders', { roles: [...new Set(input.missingSenders)].join(', ') }));
  if (input.bbbNoAnswer) result.reasons.push(t('slo.bbbNoAnswer', { count: input.bbbNoAnswer }));
  if (input.bbb) {
    const { participants, expectedParticipants, videos, expectedVideos } = input.bbb;
    // Bots within the allowed join failures are already accounted for.
    const off = (actual: number, expected: number) => Math.abs(actual - expected) > Math.floor((expected * slo.maxJoinFailurePct) / 100);
    if (off(participants, expectedParticipants)) {
      result.reasons.push(t('slo.bbbParticipants', { actual: participants, expected: expectedParticipants }));
    }
    if (off(videos, expectedVideos)) result.reasons.push(t('slo.bbbCameras', { actual: videos, expected: expectedVideos }));
  }
  if (result.reasons.length) result.verdict = 'fail';

  // Checked last on purpose: an overloaded generator voids any finding about the server.
  const invalid: string[] = [];
  if ((result.botCpuP95Pct ?? 0) > slo.maxBotCpuPct) {
    invalid.push(t('slo.botCpu', { value: result.botCpuP95Pct ?? 0, max: slo.maxBotCpuPct }));
  }
  if ((result.botThrottledP95Pct ?? 0) > slo.maxBotThrottledPct) {
    invalid.push(t('slo.botThrottled', { value: result.botThrottledP95Pct ?? 0, max: slo.maxBotThrottledPct }));
  }
  // A single crashed pod among hundreds is tolerated like a failed join.
  const faults = input.generatorFaults ?? 0;
  const tolerated = (input.expectedBots * slo.maxJoinFailurePct) / 100;
  if (faults > tolerated || input.senderFaults) invalid.push(t('slo.generatorFaults', { count: faults }));
  const stalled = new Set(input.samples.filter((x) => x.sample.stalled).map((x) => x.botId));
  if (stalled.size > tolerated || input.senders?.some((id) => stalled.has(id))) invalid.push(t('slo.stalled', { count: stalled.size }));
  if (input.expectedBots > 0 && reporting === 0) invalid.push(t('slo.noSamples'));
  if (invalid.length) {
    result.verdict = 'invalid';
    result.reasons.unshift(...invalid);
  }
  return result;
}
