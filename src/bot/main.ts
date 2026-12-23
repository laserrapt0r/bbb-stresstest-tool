import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type Page } from 'playwright';
import type { Assignment, BotCommand, BotSample, BotState, Heartbeat } from '../shared/protocol.js';
import { joinMeeting, nextSlide, sharesScreen } from './client.js';
import { readCgroupCpu, StatsCollector, throttledPct, trackPeerConnections } from './rtcStats.js';

const controllerUrl = required('CONTROLLER_URL').replace(/\/+$/, '');
const runId = required('RUN_ID');
const token = required('BOT_TOKEN');
const mediaDir = process.env.MEDIA_DIR ?? '/app/media';
const botId = process.env.BOT_ID ?? `${hostname()}-${randomUUID().slice(0, 6)}`;
const group = process.env.BOT_GROUP ? Number(process.env.BOT_GROUP) : undefined;
/** Without a controller nobody could stop this bot, so it leaves on its own. */
const MAX_CONTROLLER_SILENCE_MS = 120_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is missing`);
  return value;
}

function chromiumArgs(a: Assignment): string[] {
  const args = [
    // The restricted profile rules out the sandbox's user namespaces. Bots only open the
    // configured BBB server. BBB's own test suite runs the same way.
    '--no-sandbox',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${mediaDir}/video.y4m`,
    `--use-file-for-fake-audio-capture=${mediaDir}/speech.wav`,
    '--auto-select-desktop-capture-source=Entire screen',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-gpu',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
  if (a.network.ignoreTlsErrors) args.push('--ignore-certificate-errors');
  if (a.network.webrtcIpPolicy) args.push(`--force-webrtc-ip-handling-policy=${a.network.webrtcIpPolicy}`);
  args.push(...(a.network.extraChromiumArgs ?? []));
  return args;
}

/** A join URL carries the password and checksum of its bot, and errors end up in logs and reports. */
const describe = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).split('\n')[0]!.replace(/https?:\/\/\S+/g, '<url>');

class Bot {
  private state: BotState = 'idle';
  private error: string | undefined;
  private generatorFault = false;
  private joinSeconds: number | undefined;
  private joinThrottledPct: number | undefined;
  private missingSelectors: string[] | undefined;
  private browser: Browser | undefined;
  private page: Page | undefined;
  private sharing = false;
  private missingShares = 0;
  private stopping = false;
  private lastControllerContact = Date.now();
  private readonly stats = new StatsCollector();
  private slideTimer: NodeJS.Timeout | undefined;

  private async post(path: string, body: unknown): Promise<BotCommand> {
    const res = await fetch(`${controllerUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Controller answered with HTTP ${res.status}`);
    this.lastControllerContact = Date.now();
    return (await res.json()) as BotCommand;
  }

  private async heartbeat(sample?: BotSample): Promise<BotCommand> {
    const body: Heartbeat = {
      botId,
      ...(group !== undefined ? { group } : {}),
      state: this.state,
      ...(this.error ? { error: this.error } : {}),
      ...(this.generatorFault ? { generatorFault: true } : {}),
      ...(this.joinSeconds !== undefined ? { joinSeconds: this.joinSeconds } : {}),
      ...(this.joinThrottledPct !== undefined ? { joinThrottledPct: this.joinThrottledPct } : {}),
      ...(sample ? { sample } : {}),
      ...(this.missingSelectors ? { missingSelectors: this.missingSelectors } : {}),
    };
    return this.post(`/internal/runs/${runId}/heartbeat`, body);
  }

  private broken(error: string): void {
    if (this.stopping) return;
    this.generatorFault = true;
    this.state = 'lost';
    this.error = error;
    console.error(error);
  }

  private async join(a: Assignment): Promise<void> {
    this.state = 'joining';
    const started = Date.now();
    const cpuBefore = await readCgroupCpu();
    let browserReady = false;
    try {
      this.browser = await chromium.launch({
        headless: true,
        args: chromiumArgs(a),
        ...(a.network.proxy ? { proxy: a.network.proxy } : {}),
      });
      const context = await this.browser.newContext({
        viewport: { width: 1366, height: 768 },
        ignoreHTTPSErrors: a.network.ignoreTlsErrors ?? false,
        permissions: ['camera', 'microphone'],
      });
      await context.addInitScript(trackPeerConnections);
      this.page = await context.newPage();
      // Usually out of memory: the renderer or the whole browser is gone.
      this.page.on('crash', () => this.broken('Page crashed'));
      this.browser.on('disconnected', () => this.broken('Browser crashed'));
      browserReady = true;
      this.missingSelectors = await joinMeeting(this.page, a.joinUrl, a.role, { probe: a.probe });
      this.joinSeconds = (Date.now() - started) / 1000;
      this.joinThrottledPct = throttledPct(cpuBefore, await readCgroupCpu());
      if (this.generatorFault) return;
      this.state = 'joined';
      this.sharing = a.role.screenshare;
      if (a.role.nextSlideEverySeconds) {
        this.slideTimer = setInterval(() => {
          if (this.page) void nextSlide(this.page);
        }, a.role.nextSlideEverySeconds * 1000);
      }
    } catch (err) {
      if (this.generatorFault) return;
      // Without a browser BBB was never involved.
      this.generatorFault = !browserReady;
      this.state = 'failed';
      this.error = describe(err);
      this.joinThrottledPct = throttledPct(cpuBefore, await readCgroupCpu());
      console.error(`Join failed: ${this.error}`);
    }
  }

  private async measure(): Promise<BotSample | undefined> {
    if (!this.page || this.state !== 'joined') return undefined;
    if (this.page.isClosed()) {
      this.state = 'lost';
      this.error = 'Page closed';
      return undefined;
    }
    try {
      const sample = await this.stats.sample(this.page);
      if (this.sharing && !sample.stalled) {
        this.missingShares = (await sharesScreen(this.page)) ? 0 : this.missingShares + 1;
        // Twice in a row: the client may just be redrawing its buttons.
        if (this.missingShares > 1 && !this.generatorFault) {
          this.state = 'lost';
          this.error = 'Screen share ended';
          return undefined;
        }
      }
      return sample;
    } catch (err) {
      if (!this.generatorFault) {
        this.state = 'lost';
        this.error = describe(err);
      }
      return undefined;
    }
  }

  async run(): Promise<void> {
    let pollMs = 1000 + Math.random() * 1000; // spreads the first requests of many pods
    for (;;) {
      if (Date.now() - this.lastControllerContact > MAX_CONTROLLER_SILENCE_MS) {
        console.error('Controller unreachable, bot exits');
        break;
      }
      await sleep(pollMs);
      let command: BotCommand;
      try {
        command = await this.heartbeat(await this.measure());
      } catch (err) {
        console.error(`Heartbeat failed: ${String(err)}`);
        continue;
      }
      if (command.command === 'stop') break;
      pollMs = command.pollMs;
      if (command.command === 'join') void this.join(command.assignment);
    }
    if (this.slideTimer) clearInterval(this.slideTimer);
    this.stopping = true;
    this.state = 'stopped';
    await this.browser?.close().catch(() => undefined);
    await this.heartbeat().catch(() => undefined);
  }
}

await new Bot().run();
process.exit(0);
