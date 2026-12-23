import { z } from 'zod';
import { t } from './i18n.js';

const cpuQuantity = z.string().regex(/^\d+(\.\d+)?m?$/, 'e.g. 1500m or 2');
/** Far above any real test. A typing error must not fill the memory of the controller. */
const users = z.number().int().positive().max(20_000);
const memoryQuantity = z.string().regex(/^\d+(\.\d+)?(Ki|Mi|Gi)$/, 'e.g. 768Mi or 1Gi');

export const roleSchema = z
  .strictObject({
    name: z.string().min(1).max(40),
    /** Fixed number of users per meeting. Exactly one role may use `fill` instead. */
    count: users.optional(),
    /** Takes every seat left after the fixed roles: this role grows with the load. */
    fill: z.boolean().optional(),
    moderator: z.boolean().default(false),
    audio: z.enum(['none', 'listen', 'microphone']).default('listen'),
    /** Keeps a microphone muted. Muted users do not load the audio mixing. */
    muted: z.boolean().default(false),
    webcam: z.boolean().default(false),
    screenshare: z.boolean().default(false),
    /** Presenter activity: moves to the next slide in this interval. */
    nextSlideEverySeconds: z.number().int().positive().optional(),
    /** Pod size of this role. Without a value, `bot.cpu` and `bot.memory` apply. */
    cpu: cpuQuantity.optional(),
    memory: memoryQuantity.optional(),
  })
  .refine((r) => (r.count !== undefined) !== (r.fill === true), {
    error: () => t('role.countOrFill'),
  })
  .refine((r) => !r.screenshare || r.moderator, {
    error: () => t('role.screenshareModerator'),
  });

export const sloSchema = z.strictObject({
  maxJoinFailurePct: z.number().min(0).default(2),
  maxJoinP95Seconds: z.number().positive().default(15),
  maxAudioLossPct: z.number().min(0).default(3),
  maxVideoLossPct: z.number().min(0).default(3),
  maxJitterMs: z.number().positive().default(60),
  maxRttMs: z.number().positive().default(400),
  /** Video freezes per received stream and minute. Over TCP this is the key signal: TCP hides loss. */
  maxFreezesPerMinute: z.number().min(0).default(3),
  /** Share of joined bots that receive no audio or no video at all although somebody sends it. */
  maxNoMediaPct: z.number().min(0).default(2),
  /** Share of bots whose own loss or freezes exceed the limits above. */
  maxAffectedPct: z.number().min(0).default(5),
  /** Above these values the load generator is the bottleneck: the step is invalid, not failed. */
  maxBotCpuPct: z.number().positive().default(85),
  maxBotThrottledPct: z.number().min(0).default(10),
  /** Optional server-side limits, evaluated against Prometheus (instant query). */
  prometheus: z
    .array(z.strictObject({ name: z.string(), query: z.string(), max: z.number() }))
    .default([]),
});

/** Strict: a misspelled limit would otherwise be ignored without a word. */
export const scenarioSchema = z.strictObject({
  name: z.string().min(1).max(100),
  description: z.string().max(1000).default(''),
  /** Optional English texts for the templates. The UI picks them by language. */
  nameEn: z.string().max(100).optional(),
  descriptionEn: z.string().max(1000).optional(),
  target: z.string().min(1),
  /** With the load mode `meetings` this is the highest step. */
  meetings: z.number().int().positive().max(1000).default(1),
  meeting: z
    .strictObject({
      /** Passed to /create as is, e.g. webcamsOnlyForModerator or the v4 audioBridge. */
      createParams: z.record(z.string(), z.string()).default({}),
      /** Must be reachable by the BBB server, which rejects private addresses. */
      presentationUrl: z.url().optional(),
      /** Sent along with /create, so it works without any web server. */
      presentationFile: z.strictObject({ name: z.string().min(1), base64: z.string().min(1) }).optional(),
    })
    .default({ createParams: {} }),
  roles: z.array(roleSchema).min(1),
  load: z.discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('fixed'),
      usersPerMeeting: users,
      joinPerSecond: z.number().positive().default(1),
      holdSeconds: z.number().int().positive().default(300),
      settleSeconds: z.number().int().min(0).default(30),
    }),
    z.strictObject({
      mode: z.literal('steps'),
      startUsers: users,
      stepUsers: users,
      maxUsers: users,
      joinPerSecond: z.number().positive().default(1),
      holdSeconds: z.number().int().positive().default(180),
      settleSeconds: z.number().int().min(0).default(30),
    }),
    /** Meetings of one size, more of them with each step, up to `meetings`. */
    z.strictObject({
      mode: z.literal('meetings'),
      usersPerMeeting: users,
      startMeetings: z.number().int().positive().max(1000),
      stepMeetings: z.number().int().positive().max(1000),
      joinPerSecond: z.number().positive().default(1),
      holdSeconds: z.number().int().positive().default(180),
      settleSeconds: z.number().int().min(0).default(30),
    }),
  ]),
  slo: sloSchema.prefault({}),
  bot: z
    .strictObject({
      cpu: cpuQuantity.default('2'),
      memory: memoryQuantity.default('3Gi'),
      shmSize: memoryQuantity.default('512Mi'),
    })
    .prefault({}),
});

export type Scenario = z.infer<typeof scenarioSchema>;
export type Role = z.infer<typeof roleSchema>;
export type Slo = z.infer<typeof sloSchema>;
