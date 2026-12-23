import { z } from 'zod';
import type { Role } from './scenario.js';

const botState = z.enum(['idle', 'joining', 'joined', 'failed', 'lost', 'stopped']);
export type BotState = z.infer<typeof botState>;

/** Nobody waits longer than this to get into a meeting. The bot gives up and names the stage it is stuck in. */
export const JOIN_LIMIT_SECONDS = 60;

/** Everything a bot needs. The API secret stays in the controller. */
export interface Assignment {
  joinUrl: string;
  role: Role;
  network: BotNetwork;
  /** Self-test: also report expected UI elements that are missing. */
  probe?: boolean;
}

export interface BotNetwork {
  proxy?: { server: string; bypass?: string; username?: string; password?: string };
  /** Chromium --force-webrtc-ip-handling-policy, e.g. disable_non_proxied_udp. */
  webrtcIpPolicy?: string;
  ignoreTlsErrors?: boolean;
  extraChromiumArgs?: string[];
}

const count = z.number().min(0);

/** One heartbeat interval of one bot. Counters are deltas. */
const sampleSchema = z.object({
  /** Real length of the interval. A busy bot reports less often. */
  seconds: count.optional(),
  audioPackets: count,
  audioLost: count,
  videoPackets: count,
  videoLost: count,
  framesDecoded: count,
  freezes: count,
  /** Video packets of the shared screen alone, 0 if none is shown. A camera would hide a missing screen. */
  screenPackets: count.optional(),
  /** Inbound video streams of this interval. */
  videoStreams: count,
  /** Those shown without a break during the whole interval. Only they count for freezes. */
  steadyStreams: count.optional(),
  jitterMs: count.optional(),
  rttMs: count.optional(),
  /** e.g. relay/tcp or host/udp */
  mediaPath: z.string().max(60).optional(),
  connected: count,
  cpuPct: count.optional(),
  throttledPct: count.optional(),
  /** The page did not answer in time, so the media counters of this interval are missing. */
  stalled: z.boolean().optional(),
});
export type BotSample = z.infer<typeof sampleSchema>;

/** Bots are only half trusted: their token is readable in the job, and the UI shows these values. */
export const heartbeatSchema = z.object({
  botId: z.string().min(1).max(253),
  /** Index of the size group this pod was built for. Bots started by hand send none and take any seat. */
  group: z.number().int().min(0).optional(),
  state: botState,
  error: z.string().transform((text) => text.slice(0, 500)).optional(),
  /** The bot itself broke, e.g. its browser crashed. That says nothing about the server. */
  generatorFault: z.boolean().optional(),
  joinSeconds: count.optional(),
  /** CPU throttling of the bot while it joined. Explains slow joins that are not the server's fault. */
  joinThrottledPct: count.optional(),
  sample: sampleSchema.optional(),
  missingSelectors: z.array(z.string().max(60)).max(50).optional(),
});
export type Heartbeat = z.infer<typeof heartbeatSchema>;

export type BotCommand =
  | { command: 'wait'; pollMs: number }
  | { command: 'join'; assignment: Assignment; pollMs: number }
  | { command: 'continue'; pollMs: number }
  | { command: 'stop' };
