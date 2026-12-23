import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { BbbClient, encodeQuery, signQuery, type MeetingInfo, type PresentationSource } from '../shared/bbbApi.js';
import { evaluateStep, shownQuality, type StepResult, type TimelinePoint } from '../shared/evaluate.js';
import { t } from '../shared/i18n.js';
import { botGroups, buildSlots, fullMeeting, groupOf, loadSteps, type BotGroup, type LoadStep, type Slot } from '../shared/plan.js';
import type { Assignment, BotCommand, BotNetwork, BotSample, BotState, Heartbeat } from '../shared/protocol.js';
import { JOIN_LIMIT_SECONDS } from '../shared/protocol.js';
import type { Scenario } from '../shared/scenario.js';
import { joinUserdata } from '../bot/userdata.js';
import type { BotBackend } from './backend.js';
import type { SelfTestResult } from './selftest.js';
import type { Target } from './config.js';

export type RunPhase = 'starting' | 'waiting-for-bots' | 'running' | 'stopping' | 'finished';
export type RunOutcome = 'completed' | 'limit-found' | 'invalid' | 'aborted' | 'error';

export interface StepRecord extends StepResult {
  /** Values of the Prometheus rules at the end of the step. */
  serverMetrics?: { name: string; value: number; max: number }[];
  usersPerMeeting: number;
  /** Missing in records of older versions, where every step had all meetings. */
  meetings?: number;
  totalUsers: number;
  meetingInfo: MeetingInfo[];
  startedAt: string;
  finishedAt: string;
  /** The measuring window, without joining and settling. */
  measuredFrom?: string;
  measuredTo?: string;
}

export interface RunRecord {
  id: string;
  createdAt: string;
  finishedAt?: string;
  scenario: Scenario;
  /** The test series this run belongs to. */
  seriesId?: string;
  /** Marks a self-test run, with its result once it finished. */
  kind?: 'selftest';
  selfTest?: SelfTestResult;
  missingSelectors?: string[];
  /** Summary of what the bots reported as errors. */
  botErrors?: string;
  phase: RunPhase;
  outcome?: RunOutcome;
  message?: string;
  /** Highest users per meeting whose step passed. */
  capacityUsers?: number;
  /** Only with the load mode `meetings`: the highest number of meetings that passed. */
  capacityMeetings?: number;
  steps: StepRecord[];
  timeline?: TimelinePoint[];
  log: { at: string; text: string }[];
}

interface LiveBot {
  botId: string;
  slot: Slot | undefined;
  state: BotState;
  error?: string;
  generatorFault?: boolean;
  /** Gave up on it. Only a completed join clears this, not the next heartbeat. */
  timedOut?: boolean;
  /** Got in after the time limit. For the step in which that happened, the join still counts as failed. */
  joinedLate?: boolean;
  joinSeconds?: number;
  joinThrottledPct?: number;
  activated: boolean;
  delivered: boolean;
  /** Took over a seat whose turn had already come. */
  replacement?: boolean;
  seatedAt?: number;
  joinedAt?: number;
  lastSeen: number;
}

export interface LiveStatus {
  registered: number;
  expected: number;
  byState: Record<string, number>;
  currentStep?: number;
  stepCount: number;
  usersPerMeeting?: number;
  meetings?: number;
  stepPhase?: string;
  /** Rolling values of the last minute, for the metrics endpoint. */
  quality?: StepResult;
}

const MAX_RUN_EXTRA_SECONDS = 1800;
const BOT_SILENCE_MS = 45_000;
/** Waiting bots ask at least every 4 s, and a request takes 15 s at most. */
const WAITING_SILENCE_MS = 20_000;
/** Bots give up by themselves and report the reason. The extra time lets that report arrive. */
const JOIN_TIMEOUT_MS = (JOIN_LIMIT_SECONDS + 15) * 1000;
const LIVE_WINDOW_MS = 60_000;
/** Hundreds of bots can fail in hundreds of ways, and the list ends up in the report. */
const MAX_LISTED_ERRORS = 10;
const PARALLEL_CALLS = 10;

export class Run {
  readonly token = randomBytes(24).toString('hex');
  readonly record: RunRecord;
  private readonly bots = new Map<string, LiveBot>();
  private readonly slots: Slot[];
  private readonly groups: BotGroup[];
  /** Seats whose turn to join has come. A bot that takes one of them later joins at once. */
  private readonly openSeats = new Set<number>();
  private samples: { botId: string; sample: BotSample }[] = [];
  private recent: { at: number; botId: string; sample: BotSample }[] = [];
  private collecting = false;
  private bucket: { from: number; samples: { botId: string; sample: BotSample }[] } = { from: Date.now(), samples: [] };
  private readonly bucketMs: number;
  /** Thousands of waiting bots asking every second would keep the controller busy. */
  private readonly waitMs: number;
  private abortRequested = false;
  /** Meetings that exist by now. */
  private meetings = 0;
  /** Meetings whose creation or end BBB did not confirm. */
  private readonly unconfirmed = new Set<number>();
  private readonly moderatorPw = randomBytes(8).toString('hex');
  private readonly attendeePw = randomBytes(8).toString('hex');
  private readonly bbb: BbbClient;
  private readonly fullScenario: Scenario;
  private live: { step?: number; load?: LoadStep; phase?: string } = {};

  constructor(
    scenario: Scenario,
    private readonly target: Target,
    private readonly backend: BotBackend,
    private readonly persist: (r: RunRecord) => Promise<void>,
    private readonly opts: {
      botStartTimeoutSeconds: number;
      prometheusUrl?: string;
      seriesId?: string;
      /** Set for self-tests: bots report missing UI elements and this evaluates the result. */
      selfTest?: (record: RunRecord) => SelfTestResult;
    },
  ) {
    const now = new Date();
    this.record = {
      id: `${now.toISOString().slice(0, 19).replace(/[-:T]/g, '').toLowerCase()}-${randomBytes(2).toString('hex')}`,
      createdAt: now.toISOString(),
      // The file can be large and the record gets listed often. Its name is enough for reports.
      scenario: withoutFileContent(scenario),
      ...(opts.seriesId ? { seriesId: opts.seriesId } : {}),
      ...(opts.selfTest ? { kind: 'selftest' as const } : {}),
      phase: 'starting',
      steps: [],
      log: [],
    };
    this.fullScenario = scenario;
    this.slots = buildSlots(scenario);
    this.groups = botGroups(scenario);
    this.waitMs = Math.min(4000, Math.max(1000, this.slots.length * 2));
    this.bucketMs = Math.max(15, plannedSeconds(scenario) / MAX_TIMELINE_POINTS) * 1000;
    this.bbb = new BbbClient({
      apiUrl: target.apiUrl,
      secret: target.secret,
      checksum: target.checksum,
      ...(target.proxy ? { proxy: target.proxy } : {}),
    });
  }

  get id(): string {
    return this.record.id;
  }

  get finished(): boolean {
    return this.record.phase === 'finished';
  }

  private log(text: string): void {
    this.record.log.push({ at: new Date().toISOString(), text });
    console.log(`[${this.id}] ${text}`);
    void this.save();
  }

  private pruneRecent(slackMs = 0): void {
    const since = Date.now() - LIVE_WINDOW_MS;
    // Copying the list for each of hundreds of heartbeats per second would be a waste.
    if ((this.recent[0]?.at ?? since) >= since - slackMs) return;
    const keep = this.recent.findIndex((entry) => entry.at >= since);
    if (keep !== 0) this.recent = keep < 0 ? [] : this.recent.slice(keep);
  }

  private async save(): Promise<void> {
    // A full disk must not end a measurement that is still running.
    await this.persist(this.record).catch((err) => console.error(t('run.notSaved', { error: String(err) })));
  }

  private liveQuality(): StepResult | undefined {
    this.pruneRecent();
    if (this.recent.length === 0) return undefined;
    const bots = [...this.bots.values()];
    return evaluateStep(
      {
        expectedBots: bots.filter((b) => b.activated).length,
        failedBots: bots.filter((b) => b.state === 'failed').length,
        lostBots: bots.filter((b) => b.state === 'lost').length,
        joinSeconds: bots.flatMap((b) => (b.joinSeconds !== undefined ? [b.joinSeconds] : [])),
        samples: this.recent,
        windowSeconds: LIVE_WINDOW_MS / 1000,
        prometheus: [],
        expect: { audio: false, video: false },
      },
      this.record.scenario.slo,
    );
  }

  status(): LiveStatus {
    const byState: Record<string, number> = {};
    for (const bot of this.bots.values()) byState[bot.state] = (byState[bot.state] ?? 0) + 1;
    const quality = this.liveQuality();
    return {
      registered: this.bots.size,
      expected: this.slots.length,
      byState,
      stepCount: loadSteps(this.record.scenario).length,
      ...(this.live.step !== undefined ? { currentStep: this.live.step } : {}),
      ...this.live.load,
      ...(this.live.phase !== undefined ? { stepPhase: this.live.phase } : {}),
      ...(quality ? { quality } : {}),
    };
  }

  stop(): void {
    this.abortRequested = true;
  }

  private meetingId(meeting: number): string {
    return `stress-${this.id}-m${meeting}`;
  }

  private assignment(slot: Slot): Assignment {
    const params: Record<string, string> = {
      fullName: `${slot.role.name}-${slot.meeting}-${slot.seat}`,
      meetingID: this.meetingId(slot.meeting),
      password: slot.role.moderator ? this.moderatorPw : this.attendeePw,
      userID: `stress-${this.id}-${slot.id}`,
      redirect: 'true',
      ...joinUserdata(slot.role),
    };
    const query = encodeQuery(params);
    const checksum = signQuery('join', query, this.target.secret, this.target.checksum);
    const network: BotNetwork = {
      ignoreTlsErrors: this.target.ignoreTlsErrors,
      extraChromiumArgs: this.target.extraChromiumArgs,
      ...(this.target.proxy ? { proxy: this.target.proxy } : {}),
      ...(this.target.webrtcIpPolicy ? { webrtcIpPolicy: this.target.webrtcIpPolicy } : {}),
    };
    return {
      joinUrl: `${this.target.apiUrl.replace(/\/+$/, '')}/join?${query}&checksum=${checksum}`,
      role: slot.role,
      network,
      ...(this.opts.selfTest ? { probe: true } : {}),
    };
  }

  /** Called for each bot request. Bots hold no state about the plan. */
  heartbeat(hb: Heartbeat): BotCommand {
    let bot = this.bots.get(hb.botId);
    if (!bot) {
      bot = { botId: hb.botId, slot: undefined, state: 'idle', activated: false, delivered: false, lastSeen: Date.now() };
      this.bots.set(hb.botId, bot);
    }
    bot.lastSeen = Date.now();
    // A pod only fits the roles of its size.
    const fits = (s: Slot) => hb.group === undefined || groupOf(this.record.scenario, this.groups, s.role) === hb.group;
    const over = this.record.phase === 'stopping' || this.finished;
    if (!bot.slot && hb.state === 'idle' && !over) this.takeSeat(bot, fits);
    if (hb.state === 'joined' && bot.timedOut) {
      bot.timedOut = false;
      bot.joinedLate = true;
    }
    if (hb.state === 'joined') bot.joinedAt ??= Date.now();
    if (bot.timedOut) {
      bot.state = 'failed';
      if (hb.state === 'failed' && hb.error) bot.error = hb.error; // the real reason, which came after the timeout
    } else {
      bot.state = hb.state;
      if (hb.error) bot.error = hb.error;
      else delete bot.error; // e.g. the note about a silence that is over
    }
    bot.generatorFault = hb.generatorFault ?? false; // also clears the mark of a bot that was only silent for a while
    if (hb.joinSeconds !== undefined) bot.joinSeconds = hb.joinSeconds;
    if (hb.joinThrottledPct !== undefined) bot.joinThrottledPct = hb.joinThrottledPct;
    if (hb.missingSelectors?.length) {
      this.record.missingSelectors = [...new Set([...(this.record.missingSelectors ?? []), ...hb.missingSelectors])];
    }
    if (hb.sample && bot.state === 'joined') {
      this.recent.push({ at: Date.now(), botId: bot.botId, sample: hb.sample });
      this.pruneRecent(5000); // here as well: nobody may be asking for the status
      if (this.collecting) this.samples.push({ botId: bot.botId, sample: hb.sample });
      if (Date.now() - this.bucket.from >= this.bucketMs) this.recordTimeline();
      this.bucket.samples.push({ botId: bot.botId, sample: hb.sample });
    }

    if (over) return { command: 'stop' };
    if (!bot.slot) {
      // The replacement of a dead pod is often faster than the notice of the death. Sent away, it would never come back.
      const joined = new Set([...this.bots.values()].filter((b) => b.delivered).map((b) => b.slot?.id));
      const mayGetSeat = hb.state === 'idle' && this.slots.some((s) => !joined.has(s.id) && fits(s));
      if (mayGetSeat) return { command: 'wait', pollMs: 5000 };
      bot.state = 'stopped'; // nobody has to miss it later
      return { command: 'stop' };
    }
    // Still idle after the delivery means that the answer got lost or the bot restarted.
    if (bot.activated && !bot.timedOut && (!bot.delivered || hb.state === 'idle')) {
      bot.delivered = true;
      return { command: 'join', assignment: this.assignment(bot.slot), pollMs: 5000 };
    }
    return bot.delivered ? { command: 'continue', pollMs: 5000 } : { command: 'wait', pollMs: this.waitMs };
  }

  private takeSeat(bot: LiveBot, fits: (s: Slot) => boolean): void {
    this.releaseDeadSeats();
    const taken = new Set([...this.bots.values()].map((b) => b.slot?.id));
    bot.slot = this.slots.find((s) => !taken.has(s.id) && fits(s));
    bot.activated = bot.slot !== undefined && this.openSeats.has(bot.slot.id);
    bot.replacement = bot.activated;
    bot.seatedAt = Date.now();
  }

  /** A pod that died before it started to join is replaced by a new one, which needs the seat. */
  private releaseDeadSeats(): void {
    const limit = Date.now() - WAITING_SILENCE_MS;
    for (const bot of this.bots.values()) {
      if (bot.slot && !bot.delivered && bot.lastSeen < limit) {
        bot.slot = undefined;
        bot.activated = false;
        bot.generatorFault = false;
        bot.state = 'stopped';
        delete bot.error;
      }
    }
  }

  private recordTimeline(): void {
    const { from, samples } = this.bucket;
    const now = Date.now();
    this.bucket = { from: now, samples: [] };
    if (samples.length === 0) return;
    const q = evaluateStep(
      { expectedBots: 0, failedBots: 0, lostBots: 0, joinSeconds: [], samples, windowSeconds: (now - from) / 1000, prometheus: [], expect: { audio: false, video: false } },
      this.record.scenario.slo,
    );
    const shown = shownQuality(q);
    (this.record.timeline ??= []).push({
      t: Math.round((now - new Date(this.record.createdAt).getTime()) / 1000),
      bots: [...this.bots.values()].filter((b) => b.state === 'joined').length,
      audioLossPct: shown.audioLossPct, videoLossPct: shown.videoLossPct, freezesPerMinute: shown.freezesPerMinute, rttP95Ms: q.rttP95Ms, botCpuP95Pct: q.botCpuP95Pct,
    });
  }

  private activeBots(step: number): LiveBot[] {
    return [...this.bots.values()].filter((b) => b.slot && b.slot.step <= step);
  }

  private checkAbort(): void {
    if (this.abortRequested) throw new AbortError();
  }

  private async pause(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      this.checkAbort();
      await sleep(Math.min(500, Math.max(0, until - Date.now())));
    }
  }

  private async waitForBots(): Promise<void> {
    this.record.phase = 'waiting-for-bots';
    this.log(t('run.waiting', { count: this.slots.length }));
    const deadline = Date.now() + this.opts.botStartTimeoutSeconds * 1000;
    // Surplus bots of one size must not hide missing ones of another.
    const seated = () => {
      this.releaseDeadSeats();
      return [...this.bots.values()].filter((b) => b.slot).length;
    };
    while (seated() < this.slots.length) {
      if (Date.now() > deadline) {
        throw new Error(
          t('run.tooFewBots', { started: seated(), expected: this.slots.length }),
        );
      }
      await this.pause(1000);
    }
    this.log(t('run.ready'));
  }

  /** Creates the meetings that are missing for the next step and returns how many BBB refused. */
  private async createMeetings(count: number): Promise<number> {
    const from = this.meetings;
    let failed = 0;
    while (this.meetings < count) {
      const m = this.meetings++;
      for (let attempt = 1; ; attempt++) {
        this.checkAbort();
        try {
          await this.createMeeting(m);
          break;
        } catch (err) {
          // Without any load before, this is a wrong setting or an unreachable server and no limit.
          if (from === 0) throw err;
          if (attempt === 2) {
            failed++;
            this.log(t('run.createFailed', { number: m + 1, error: describeError(err) }));
            break;
          }
          await this.pause(2000);
        }
      }
    }
    if (count > from) this.log(t('run.meetingsCreated', { count: count - from - failed }));
    return failed;
  }

  private async createMeeting(m: number): Promise<void> {
    const scenario = this.fullScenario;
    const maxMinutes = Math.ceil(maxRunSeconds(scenario) / 60);
    this.unconfirmed.add(m);
    await this.bbb.create(
      {
        name: t('run.meetingName', { name: scenario.name, number: m + 1 }),
        meetingID: this.meetingId(m),
        moderatorPW: this.moderatorPw,
        attendeePW: this.attendeePw,
        record: 'false',
        // The server ends the meeting even if the controller dies.
        duration: String(maxMinutes),
        // By default BBB removes a meeting that nobody joined for 5 minutes. With many meetings, the last ones wait longer.
        meetingExpireIfNoUserJoinedInMinutes: String(maxMinutes),
        // The bots unmute those who talk. A server that joins them unmuted would let muted roles talk as well.
        muteOnStart: 'true',
        ...scenario.meeting.createParams,
      },
      presentationOf(scenario),
    );
    this.unconfirmed.delete(m);
  }

  private async activateStep(step: number): Promise<void> {
    const load = this.record.scenario.load;
    const pending = this.slots.filter((s) => s.step === step).sort((a, b) => a.seat - b.seat);
    const holders = (seats: Slot[]) => {
      const ids = new Set(seats.map((s) => s.id));
      return [...this.bots.values()].filter((b) => b.slot && ids.has(b.slot.id));
    };
    const activate = async (seats: Slot[]) => {
      for (const seat of seats) {
        this.openSeats.add(seat.id);
        for (const bot of holders([seat])) bot.activated = true;
        await this.pause(1000 / load.joinPerSecond);
      }
    };
    // BBB makes the first moderator the presenter, and only the presenter can share the screen.
    // With other moderators around, the sharing bots therefore have to be in the room first.
    const presenters = pending.filter((s) => s.role.screenshare);
    await activate(presenters);
    if (this.slots.some((s) => s.role.moderator && !s.role.screenshare)) await this.waitUntilJoined(() => holders(presenters));
    await activate(pending.filter((s) => !s.role.screenshare));
  }

  private async waitForJoins(step: number): Promise<void> {
    await this.waitUntilJoined(() => this.activeBots(step));
  }

  /** Asks for the bots each time, because a replacement can take over a seat meanwhile. */
  private async waitUntilJoined(bots: () => LiveBot[]): Promise<void> {
    const deadline = Date.now() + JOIN_TIMEOUT_MS;
    for (;;) {
      this.markSilentBots();
      const open = bots().filter((b) => b.state === 'idle' || b.state === 'joining');
      if (open.length === 0) return;
      if (Date.now() > deadline) {
        for (const bot of open) {
          // A late replacement had less time than the others. The evaluation counts it as missing on the side of the bots.
          if (bot.replacement && Date.now() - (bot.seatedAt ?? 0) < JOIN_TIMEOUT_MS) continue;
          bot.state = 'failed';
          bot.timedOut = true;
          bot.error = t('run.joinTimeout');
        }
        return;
      }
      await this.pause(1000);
    }
  }

  /**
   * A dead pod cannot say so. Until its silence is long enough, it would look like a bot that lost its media
   * and make the server fail. So everybody has to report once more after the measurement.
   */
  private async awaitLastReports(step: number): Promise<void> {
    const since = Date.now();
    for (;;) {
      this.markSilentBots();
      if (!this.activeBots(step).some((b) => b.state === 'joined' && b.lastSeen < since)) return;
      await this.pause(500);
    }
  }

  private markSilentBots(): void {
    const limit = Date.now() - BOT_SILENCE_MS;
    for (const bot of this.bots.values()) {
      if (bot.lastSeen < limit && bot.state !== 'lost' && bot.state !== 'stopped') {
        // Failed bots keep their state: they no longer matter and their error is known.
        if (bot.state !== 'failed') bot.generatorFault = true;
        bot.state = 'lost';
        bot.error ??= t('run.botSilent');
      }
    }
  }

  private async prometheusValues() {
    const { prometheusUrl } = this.opts;
    const rules = this.record.scenario.slo.prometheus;
    const values: { name: string; value: number; max: number }[] = [];
    if (!prometheusUrl) return values;
    // Several attempts: a rule without a value voids the step.
    for (const [rule, attempt] of rules.flatMap((r) => [1, 2, 3].map((n) => [r, n] as const))) {
      if (values.some((v) => v.name === rule.name)) continue;
      this.checkAbort();
      if (attempt > 1) await this.pause(2000);
      try {
        const url = `${prometheusUrl.replace(/\/+$/, '')}/api/v1/query?query=${encodeURIComponent(rule.query)}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        const body = (await res.json()) as { error?: string; data?: { result?: { value?: [number, string] }[] } };
        // e.g. a syntax error in the query
        if (body.error) throw new Error(body.error);
        // Several series, e.g. one per server: the worst one decides.
        const numbers = (body.data?.result ?? []).map((r) => Number(r.value?.[1])).filter(Number.isFinite);
        // NaN and Inf come from divisions by zero. They would pass every limit unnoticed.
        if (numbers.length) values.push({ name: rule.name, value: Math.max(...numbers), max: rule.max });
        else if (attempt === 3) this.log(t('run.promNoValue', { name: rule.name }));
      } catch (err) {
        if (attempt === 3) this.log(t('run.promFailed', { name: rule.name, error: describeError(err) }));
      }
    }
    return values;
  }

  private async meetingInfos(): Promise<MeetingInfo[]> {
    const infos: MeetingInfo[] = [];
    const ask = async (m: number) => {
      // Several attempts: the check matters most when the server is under load.
      for (let attempt = 1; attempt <= 3; attempt++) {
        this.checkAbort();
        try {
          const info = await this.bbb.getMeetingInfo(this.meetingId(m));
          if (!info) throw new Error(t('run.meetingUnknown'));
          infos.push(info);
          return;
        } catch (err) {
          if (attempt === 3) this.log(t('run.meetingInfoFailed', { number: m + 1, error: describeError(err) }));
          else await this.pause(2000);
        }
      }
    };
    // In small groups: one after the other, a hanging server would block for minutes per meeting.
    const { meetings } = this;
    for (let from = 0; from < meetings; from += PARALLEL_CALLS) {
      await Promise.all(Array.from({ length: Math.min(PARALLEL_CALLS, meetings - from) }, (_, i) => ask(from + i)));
    }
    return infos;
  }

  private async runStep(step: number, stepLoad: LoadStep): Promise<StepRecord> {
    const { load, slo } = this.record.scenario;
    const { usersPerMeeting: users, meetings } = stepLoad;
    const startedAt = new Date().toISOString();
    this.live = { step, load: stepLoad, phase: t('phase.join') };
    this.log(t(load.mode === 'meetings' ? 'run.step.meetings' : 'run.step', { step: step + 1, users, meetings }));
    const notCreated = await this.createMeetings(meetings);
    await this.activateStep(step);
    await this.waitForJoins(step);

    this.live.phase = t('phase.settle');
    await this.pause(load.settleSeconds * 1000);

    this.live.phase = t('phase.measure');
    this.samples = [];
    const measuringSince = Date.now();
    const measuredFrom = new Date(measuringSince).toISOString();
    this.collecting = true;
    await this.pause(load.holdSeconds * 1000);
    this.collecting = false;
    const measuredTo = new Date().toISOString();
    await this.awaitLastReports(step);

    // A copy: the answers of BBB can take a while, and what happens to the bots meanwhile is not part of the measurement.
    const active = this.activeBots(step).map((b) => ({
      ...b, slot: b.slot!,
      ...(b.joinedLate && b.state === 'joined' && b.slot!.step === step ? { state: 'failed' as const, joinSeconds: undefined } : {}),
    }));
    const meetingInfo = await this.meetingInfos();
    const seats = this.slots.filter((s) => s.step <= step);
    const serverMetrics = await this.prometheusValues();
    const sends = criticalSender(seats, slo.maxNoMediaPct);
    // Broken bots are judged on their own. They say nothing about the joins or the counts of BBB.
    // The same goes for a replacement that came too late: for the measurement, or for the presenter role, which somebody else has by then.
    const tooLate = (b: (typeof active)[number]) => b.state === 'idle' || b.state === 'joining' || b.state === 'stopped'
      || (b.replacement === true && ((b.state === 'joined' && (b.joinedAt ?? 0) > measuringSince) || (b.state === 'failed' && b.slot.role.screenshare)));
    const broken = active.filter((b) => (b.generatorFault && (b.state === 'failed' || b.state === 'lost')) || tooLate(b));
    const healthy = active.filter((b) => !broken.includes(b));
    // Every seat was taken at the start. An empty one lost its pod before its turn.
    const held = new Set(active.map((b) => b.slot!.id));
    const empty = seats.filter((s) => !held.has(s.id));
    const gone = [...empty, ...broken.map((b) => b.slot!)];
    const missingRules = slo.prometheus.map((r) => r.name).filter((name) => !serverMetrics.some((m) => m.name === name));
    const joined = healthy.filter((b) => b.state === 'joined');
    const notIn = healthy.filter((b) => b.state === 'failed' || b.state === 'lost');
    // Those that left while BBB was answering may be missing in its counts.
    const left = joined.filter((b) => this.bots.get(b.botId)?.state !== 'joined');
    const newBots = healthy.filter((b) => b.slot?.step === step);
    // Nobody can receive what a broken bot does not send.
    const missing = new Set(gone);
    const sending = seats.filter((s) => !missing.has(s));
    const receivers = joined.map((b) => ({ botId: b.botId, ...expectedMedia(b.slot!, sending, this.record.scenario) }));
    const result = evaluateStep(
      {
        expectedBots: users * meetings,
        failedBots: healthy.filter((b) => b.state === 'failed').length,
        lostBots: healthy.filter((b) => b.state === 'lost').length,
        // Only the bots of this step: the many earlier ones would hide slow joins under the new load.
        joinSeconds: newBots.flatMap((b) => (b.joinSeconds !== undefined ? [b.joinSeconds] : [])),
        newJoins: { bots: newBots.length, failed: newBots.filter((b) => b.state === 'failed').length },
        joinThrottledPcts: newBots.flatMap((b) => (b.joinThrottledPct !== undefined ? [b.joinThrottledPct] : [])),
        samples: this.samples,
        windowSeconds: load.holdSeconds,
        prometheus: serverMetrics,
        missingRules,
        expect: {
          audio: receivers.some((r) => r.audio),
          video: receivers.some((r) => r.video),
        },
        receivers,
        senders: joined.filter((b) => sends(b.slot!)).map((b) => b.botId),
        missingSenders: notIn.filter((b) => sends(b.slot!)).map((b) => b.slot!.role.name),
        generatorFaults: gone.length,
        senderFaults: gone.filter(sends).length,
        bbbNoAnswer: Math.max(0, meetings - meetingInfo.length - notCreated),
        notCreated,
        ...(meetingInfo.length === meetings
          ? {
              bbb: {
                participants: meetingInfo.reduce((t, m) => t + m.participantCount, 0),
                expectedParticipants: users * meetings - gone.length,
                notIn: notIn.length + left.length,
                gone: gone.length,
                videos: meetingInfo.reduce((t, m) => t + m.videoCount, 0),
                expectedVideos: seats.filter((s) => s.role.webcam).length - gone.filter((s) => s.role.webcam).length,
                videosNotIn: [...notIn, ...left].filter((b) => b.slot.role.webcam).length,
                videosGone: gone.filter((s) => s.role.webcam).length,
              },
            }
          : {}),
      },
      slo,
    );
    if (this.samples.length && result.botCpuP95Pct === null) this.log(t('run.noCpuData'));
    return {
      ...result,
      ...(serverMetrics.length ? { serverMetrics } : {}),
      ...stepLoad,
      totalUsers: users * meetings,
      meetingInfo,
      startedAt,
      finishedAt: new Date().toISOString(),
      measuredFrom,
      measuredTo,
    };
  }

  private failureSummary(): string {
    const errors = new Map<string, number>();
    for (const bot of this.bots.values()) {
      if (bot.error) errors.set(bot.error, (errors.get(bot.error) ?? 0) + 1);
    }
    const sorted = [...errors].sort((a, b) => b[1] - a[1]);
    const more = sorted.length - MAX_LISTED_ERRORS;
    return sorted.slice(0, MAX_LISTED_ERRORS).map(([e, n]) => `${n}x ${e}`).join('; ') + (more > 0 ? `; … (+${more})` : '');
  }

  /** Never rejects. All cleanup happens here, also after errors and aborts. */
  async execute(): Promise<void> {
    const { scenario } = this.record;
    let outcome: RunOutcome = 'completed';
    try {
      await this.backend.start({
        id: this.id,
        token: this.token,
        scenario,
        maxSeconds: Math.ceil(maxRunSeconds(scenario) + this.opts.botStartTimeoutSeconds),
      });
      await this.waitForBots();
      this.record.phase = 'running';

      for (const [step, load] of loadSteps(scenario).entries()) {
        const record = await this.runStep(step, load);
        this.record.steps.push(record);
        await this.save();
        const verdict = `${record.verdict}${record.reasons.length ? ` (${record.reasons.join('; ')})` : ''}`;
        this.log(t('run.stepResult', { step: step + 1, verdict }));
        if (record.verdict === 'invalid') {
          outcome = 'invalid';
          this.record.message = t('run.stepInvalid', { reasons: (record.voidReasons ?? record.reasons).join('; ') });
          break;
        }
        if (record.verdict === 'fail') {
          outcome = 'limit-found';
          break;
        }
        this.record.capacityUsers = load.usersPerMeeting;
        if (scenario.load.mode === 'meetings') this.record.capacityMeetings = load.meetings;
      }
    } catch (err) {
      if (err instanceof AbortError) {
        outcome = 'aborted';
        this.record.message = t('run.aborted');
      } else {
        outcome = 'error';
        this.record.message = describeError(err);
      }
      this.log(t('run.abort', { message: this.record.message ?? '' }));
    }

    const failures = this.failureSummary();
    if (failures) {
      this.record.botErrors = failures;
      this.log(t('run.botErrors', { errors: failures }));
    }
    await this.teardown();
    this.record.outcome = outcome;
    this.record.finishedAt = new Date().toISOString();
    if (this.opts.selfTest) {
      this.record.selfTest = this.opts.selfTest(this.record);
      // Busy bots void the values, but the self-test only proves the paths. Its own check mentions them.
      if (this.record.selfTest.ok) delete this.record.message;
    }
    this.record.phase = 'finished';
    this.log(t('run.finished', { outcome }));
    await this.save();
  }

  private async teardown(): Promise<void> {
    this.record.phase = 'stopping';
    this.collecting = false;
    this.recordTimeline();
    // In parallel: with an unreachable server, each call takes until its timeout.
    await this.endMeetings(Array.from({ length: this.meetings }, (_, m) => m));
    // Bots pick up the stop with their next heartbeat, then the job gets removed.
    await sleep(7000);
    await this.backend.stop(this.id, this.record.scenario).catch((err) => this.log(t('run.botsNotRemoved', { error: String(err) })));
    // A slow server may have created a meeting after the answer was given up. Nobody would join it, and it would stay for hours.
    await this.endMeetings([...this.unconfirmed]);
  }

  private async endMeetings(meetings: number[]): Promise<void> {
    await Promise.all(meetings.map((m) => this.bbb.end(this.meetingId(m), this.moderatorPw).catch(() => { this.unconfirmed.add(m); })));
  }
}

class AbortError extends Error {}

const FEW_SENDERS = 5;

/**
 * Nobody can replace the presenter or one of few speakers or cameras. One of a hundred cameras falls under the usual tolerances.
 * The same goes for the senders of one meeting among so many that even its complete loss would be tolerated.
 */
export function criticalSender(seats: Slot[], toleratedPct = 0): (s: Slot) => boolean {
  if (100 / new Set(seats.map((s) => s.meeting)).size <= toleratedPct) return () => false;
  const speaks = (s: Slot) => s.role.audio === 'microphone' && !s.role.muted;
  const count = new Map<string, number>();
  for (const s of seats) {
    if (speaks(s)) count.set(`${s.meeting}:voice`, (count.get(`${s.meeting}:voice`) ?? 0) + 1);
    if (s.role.webcam) count.set(`${s.meeting}:camera`, (count.get(`${s.meeting}:camera`) ?? 0) + 1);
  }
  const few = (s: Slot, kind: string) => (count.get(`${s.meeting}:${kind}`) ?? 0) <= FEW_SENDERS;
  return (s) => s.role.screenshare || (speaks(s) && few(s, 'voice')) || (s.role.webcam && few(s, 'camera'));
}

/** What somebody else in the same meeting sends to this seat. */
export function expectedMedia(own: Slot, seats: Slot[], scenario: Scenario): { audio: boolean; video: boolean; screen: boolean } {
  const others = seats.filter((s) => s.meeting === own.meeting && s.id !== own.id);
  const seesCameras = own.role.moderator || scenario.meeting.createParams.webcamsOnlyForModerator !== 'true';
  return {
    // Only a speaker guarantees packets: LiveKit stays silent while nobody talks.
    audio: own.role.audio !== 'none' && others.some((s) => s.role.audio === 'microphone' && !s.role.muted),
    video: others.some((s) => s.role.screenshare || (s.role.webcam && seesCameras)),
    screen: others.some((s) => s.role.screenshare),
  };
}

function withoutFileContent(scenario: Scenario): Scenario {
  const file = scenario.meeting.presentationFile;
  if (!file) return scenario;
  return { ...scenario, meeting: { ...scenario.meeting, presentationFile: { name: file.name, base64: '' } } };
}

function presentationOf({ meeting }: Scenario): PresentationSource | undefined {
  if (meeting.presentationFile) return meeting.presentationFile;
  return meeting.presentationUrl ? { url: meeting.presentationUrl } : undefined;
}

/** fetch() only says "fetch failed", the reason sits in the cause. Addresses can be signed, and this text ends up in reports. */
function describeError(err: unknown): string {
  return errorText(err).replace(/https?:\/\/\S+/g, '<url>');
}

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? `: ${err.cause.message}` : '';
  return `${err.message}${cause}`;
}

const MAX_TIMELINE_POINTS = 200;

function plannedSeconds(s: Scenario): number {
  return loadSteps(s).length * (s.load.holdSeconds + s.load.settleSeconds + 30) + (fullMeeting(s) * s.meetings) / s.load.joinPerSecond;
}

export function maxRunSeconds(s: Scenario): number {
  const steps = loadSteps(s).length;
  const perStep = s.load.holdSeconds + s.load.settleSeconds + JOIN_TIMEOUT_MS / 1000;
  return steps * perStep + fullMeeting(s) * s.meetings / s.load.joinPerSecond + JOIN_TIMEOUT_MS / 1000 + MAX_RUN_EXTRA_SECONDS;
}
