import type { Page } from 'playwright';
import { readFile } from 'node:fs/promises';
import type { BotSample } from '../shared/protocol.js';
import { ui } from './selectors.js';

/** Runs in the page before any BBB code, so every peer connection gets recorded. */
export const trackPeerConnections = `(() => {
  const Native = window.RTCPeerConnection;
  if (!Native || window.__stressPcs) return;
  window.__stressPcs = [];
  let next = 0;
  window.RTCPeerConnection = class extends Native {
    constructor(...args) {
      super(...args);
      this.__stressId = next++;
      // Chromium allows 500 connections per page and only frees closed ones that nobody holds any more.
      window.__stressPcs = window.__stressPcs.filter((pc) => pc.connectionState !== 'closed');
      window.__stressPcs.push(this);
    }
  };
  // BBB pages the cameras by voice activity. A camera coming back to the page has a gap that WebRTC
  // counts as a freeze. So remember when each track last appeared in or vanished from a video element.
  const shown = (window.__stressShown = new Map());
  setInterval(() => {
    const visible = new Set();
    for (const video of document.querySelectorAll('video')) {
      for (const track of video.srcObject?.getVideoTracks?.() ?? []) visible.add(track.id);
    }
    for (const [id, state] of shown) {
      // Long gone, the connection has ended. Long tests would otherwise collect thousands.
      if (!visible.has(id) && !state.visible && performance.now() - state.changed > 600000) shown.delete(id);
    }
    for (const id of new Set([...visible, ...shown.keys()])) {
      if (shown.get(id)?.visible !== visible.has(id)) shown.set(id, { visible: visible.has(id), changed: performance.now() });
    }
  }, 500);
})();`;

interface RawTotals {
  streams: Record<string, { kind: string; packets: number; lost: number; frames: number; freezes: number; track?: string; visible?: boolean; changed?: number }>;
  /** Clock of the page, for the time of the visibility changes. */
  now?: number;
  jitterMs?: number;
  rttMs?: number;
  mediaPath?: string;
  connected: number;
  /** Id of the track that shows the shared screen. */
  screenTrack?: string | undefined;
}

const readStats = (screenVideo: string): Promise<RawTotals> =>
  (async () => {
    const pcs = ((window as unknown as { __stressPcs?: RTCPeerConnection[] }).__stressPcs ?? []).filter(
      (pc) => pc.connectionState !== 'closed',
    );
    const totals: RawTotals = { streams: {}, connected: 0, now: performance.now() };
    const shown = (window as unknown as { __stressShown?: Map<string, { visible: boolean; changed: number }> }).__stressShown;
    const screen = (document.querySelector<HTMLVideoElement>(screenVideo)?.srcObject as MediaStream | null | undefined)?.getVideoTracks()[0];
    if (screen?.readyState === 'live') totals.screenTrack = screen.id;
    const jitters: number[] = [];
    const rtts: number[] = [];
    const paths: string[] = [];

    await Promise.all(
      pcs.map(async (pc) => {
        // A list index would shift when a connection closes, and the counters of all others would restart.
        const pcId = (pc as unknown as { __stressId: number }).__stressId;
        if (pc.connectionState === 'connected') totals.connected += 1;
        const report = await pc.getStats();
        const byId = new Map<string, any>();
        report.forEach((entry: any) => byId.set(entry.id, entry));
        for (const entry of byId.values()) {
          if (entry.type === 'inbound-rtp') {
            totals.streams[`${pcId}:${entry.id}`] = {
              kind: entry.kind,
              packets: entry.packetsReceived ?? 0,
              lost: entry.packetsLost ?? 0,
              frames: entry.framesDecoded ?? 0,
              freezes: entry.freezeCount ?? 0,
              track: entry.trackIdentifier,
              ...shown?.get(entry.trackIdentifier),
            };
            if (entry.kind === 'audio' && entry.jitter !== undefined) jitters.push(entry.jitter * 1000);
          }
          if (entry.type === 'candidate-pair' && entry.nominated && entry.state === 'succeeded') {
            if (entry.currentRoundTripTime !== undefined) rtts.push(entry.currentRoundTripTime * 1000);
            const local = byId.get(entry.localCandidateId);
            if (local) paths.push(`${local.candidateType}/${local.relayProtocol ?? local.protocol}`);
          }
        }
      }),
    );
    if (jitters.length) totals.jitterMs = Math.max(...jitters);
    if (rtts.length) totals.rttMs = Math.max(...rtts);
    // Audio, camera and screen can take different ways.
    if (paths.length) totals.mediaPath = [...new Set(paths)].sort().join('+').slice(0, 60);
    return totals;
  })();

export interface CgroupCpu {
  usageUs: number;
  periods: number;
  throttled: number;
  at: number;
}

/** cgroup v2 of this container. Undefined where the file does not exist. */
export async function readCgroupCpu(): Promise<(CgroupCpu & { limitCores: number }) | undefined> {
  try {
    const stat = await readFile('/sys/fs/cgroup/cpu.stat', 'utf8');
    const max = (await readFile('/sys/fs/cgroup/cpu.max', 'utf8')).trim().split(/\s+/);
    const value = (key: string) => Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0);
    const limitCores = max[0] === 'max' ? (await import('node:os')).availableParallelism() : Number(max[0]) / Number(max[1]);
    return {
      usageUs: value('usage_usec'),
      periods: value('nr_periods'),
      throttled: value('nr_throttled'),
      at: Date.now(),
      limitCores,
    };
  } catch {
    return undefined;
  }
}

/** Share of the CPU periods between two readings in which the container was throttled. */
export function throttledPct(before: CgroupCpu | undefined, after: CgroupCpu | undefined): number | undefined {
  if (!before || !after || after.periods <= before.periods) return undefined;
  return Math.round(((after.throttled - before.throttled) / (after.periods - before.periods)) * 100);
}

const PAGE_TIMEOUT_MS = 10_000;
const EMPTY: RawTotals = { streams: {}, connected: 0 };

export class StatsCollector {
  private previous: RawTotals['streams'] = {};
  private previousNow = 0;
  private previousCpu?: CgroupCpu;

  async sample(page: Page): Promise<BotSample> {
    // An overloaded page may never answer. The CPU value has to get out anyway, it explains why.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), PAGE_TIMEOUT_MS); });
    const reading = page.evaluate(readStats, ui.screenVideo);
    reading.catch(() => undefined); // may still fail after the timeout won
    const answer = await Promise.race([reading, timeout]).finally(() => clearTimeout(timer));
    const raw = answer ?? EMPTY;
    const sample: BotSample = {
      audioPackets: 0,
      audioLost: 0,
      videoPackets: 0,
      videoLost: 0,
      framesDecoded: 0,
      freezes: 0,
      videoStreams: 0,
      steadyStreams: 0,
      connected: raw.connected,
      ...(raw.jitterMs !== undefined ? { jitterMs: raw.jitterMs } : {}),
      ...(raw.rttMs !== undefined ? { rttMs: raw.rttMs } : {}),
      ...(raw.mediaPath !== undefined ? { mediaPath: raw.mediaPath } : {}),
      ...(answer ? {} : { stalled: true }),
      // Since the last answer, because the counters also cover everything since then.
      ...(raw.now !== undefined && this.previousNow > 0 && raw.now > this.previousNow ? { seconds: (raw.now - this.previousNow) / 1000 } : {}),
    };
    if (answer) {
      if (raw.screenTrack === undefined) sample.screenPackets = 0;
      // The presenter sees a local preview, which has no inbound stream. That stays unknown.
      else if (Object.values(raw.streams).some((s) => s.track === raw.screenTrack)) sample.screenPackets = 0;
    }
    for (const [id, now] of Object.entries(raw.streams)) {
      const before = this.previous[id] ?? { kind: now.kind, packets: 0, lost: 0, frames: 0, freezes: 0 };
      const packets = Math.max(0, now.packets - before.packets);
      const lost = Math.max(0, now.lost - before.lost);
      if (now.kind === 'audio') {
        sample.audioPackets += packets;
        sample.audioLost += lost;
      } else {
        sample.videoStreams += 1;
        sample.videoPackets += packets;
        if (sample.screenPackets !== undefined && raw.screenTrack !== undefined && now.track === raw.screenTrack) sample.screenPackets += packets;
        sample.videoLost += lost;
        sample.framesDecoded += Math.max(0, now.frames - before.frames);
        // Tracks that never showed up in a video element count as usual, a freeze must not get lost.
        const steady = now.visible === undefined || (now.visible && (now.changed ?? 0) < this.previousNow);
        if (steady) {
          sample.steadyStreams = (sample.steadyStreams ?? 0) + 1;
          sample.freezes += Math.max(0, now.freezes - before.freezes);
        }
      }
    }
    if (answer) {
      // A late packet lowers the counter again. Without the highest value, the next loss would count twice.
      for (const [id, now] of Object.entries(raw.streams)) now.lost = Math.max(now.lost, this.previous[id]?.lost ?? 0);
      this.previous = raw.streams;
      this.previousNow = raw.now ?? 0;
    }

    const cpu = await readCgroupCpu();
    if (cpu && this.previousCpu) {
      const wallUs = (cpu.at - this.previousCpu.at) * 1000;
      if (wallUs > 0) sample.cpuPct = Math.round(((cpu.usageUs - this.previousCpu.usageUs) / wallUs / cpu.limitCores) * 100);
      const throttled = throttledPct(this.previousCpu, cpu);
      if (throttled !== undefined) sample.throttledPct = throttled;
    }
    this.previousCpu = cpu;
    return sample;
  }
}
