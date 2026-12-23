import type { Page } from 'playwright';
import { JOIN_LIMIT_SECONDS } from '../shared/protocol.js';
import type { Role } from '../shared/scenario.js';

import { ui } from './selectors.js';

const AUDIO_PATIENCE_MS = 4_000;
const WEBCAM_PATIENCE_MS = 8_000;
/** BBB drops a camera that does not connect after 30 s. Until then nothing is certain. */
const WEBCAM_UNCONFIRMED_MS = 35_000;
const PROBE_TIMEOUT_MS = 15_000;

/** Time left for Playwright, where 0 would mean no limit at all. */
const left = (deadline: number): number => Math.max(1, deadline - Date.now());

/**
 * The join parameters usually connect the audio without any click. Under load the BBB client sometimes
 * never opens its audio dialog, though, and leaves the user with the "Join audio" button. People click it, so do bots.
 */
async function connectAudio(page: Page, role: Role, deadline: number): Promise<void> {
  if (role.audio === 'none') return;
  const joined = page.locator(ui.audioJoined);
  const choice = page.locator(role.audio === 'listen' ? ui.listenOnlyButton : ui.microphoneButton);
  let nextClick = 0;
  let nextOpen = Date.now() + AUDIO_PATIENCE_MS;
  while (Date.now() < deadline) {
    if (await joined.isVisible()) return;
    if (Date.now() > nextClick && (await choice.isVisible())) {
      await choice.click({ timeout: 3_000 }).catch(() => undefined);
      nextClick = Date.now() + AUDIO_PATIENCE_MS;
      nextOpen = Date.now() + 3 * AUDIO_PATIENCE_MS;
    } else if (Date.now() > nextOpen && (await page.locator(ui.joinAudio).isVisible()) && !(await page.locator(ui.audioModal).isVisible())) {
      console.log('BBB did not connect the audio by itself, clicking "Join audio"');
      await page.locator(ui.joinAudio).click({ timeout: 3_000 }).catch(() => undefined);
      nextOpen = Date.now() + 3 * AUDIO_PATIENCE_MS;
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`not connected ${JOIN_LIMIT_SECONDS} s after the join started`);
}

/**
 * BBB joins microphones muted. Without this step the test understates the audio load.
 * The label can change under the click, which then mutes the microphone. So only the final state counts.
 */
async function unmute(page: Page, deadline: number): Promise<void> {
  let nextClick = 0;
  while (Date.now() < deadline) {
    if (await page.locator(ui.muteMic).isVisible()) return;
    if (Date.now() > nextClick && (await page.locator(ui.unmuteMic).isVisible())) {
      await page.locator(ui.unmuteMic).click({ timeout: 3_000 }).catch(() => undefined);
      nextClick = Date.now() + AUDIO_PATIENCE_MS;
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`microphone still muted ${JOIN_LIMIT_SECONDS} s after the join started`);
}

/** The button already says "stop" while the camera still connects. Only a negotiated sender proves the own camera: LiveKit adds the track to a connection that is already up. */
const cameraSends = (page: Page): Promise<boolean> =>
  page.evaluate(() =>
    ((window as unknown as { __stressPcs?: RTCPeerConnection[] }).__stressPcs ?? []).some(
      (pc) => pc.connectionState === 'connected' && pc.getTransceivers().some((tr) =>
        tr.sender.track?.kind === 'video' && tr.sender.track.readyState === 'live' && (tr.currentDirection ?? '').startsWith('send')),
    ),
  );

/**
 * The camera usually starts by itself. A click in that moment would hit the button after it turned into
 * "stop sharing" and end the camera, so the bot clicks only if BBB stays idle or the camera drops out again.
 */
async function connectWebcam(page: Page, deadline: number): Promise<void> {
  let nextClick = Date.now() + WEBCAM_PATIENCE_MS;
  let shownSince: number | undefined;
  while (Date.now() < deadline) {
    if (await page.locator(ui.webcamJoined).isVisible()) {
      shownSince ??= Date.now();
      if (await cameraSends(page)) return;
      if (Date.now() - shownSince > WEBCAM_UNCONFIRMED_MS) {
        // The camera count of the BBB API still catches a camera that does not work.
        console.log('BBB shows the camera as shared, but no connected sender was found');
        return;
      }
    } else {
      if (shownSince !== undefined) nextClick = Date.now() + WEBCAM_PATIENCE_MS;
      shownSince = undefined;
      if (await page.locator(ui.startSharingWebcam).isVisible()) {
        await page.locator(ui.startSharingWebcam).click({ timeout: 3_000 }).catch(() => undefined);
        nextClick = Date.now() + WEBCAM_PATIENCE_MS;
      } else if (Date.now() > nextClick && (await page.locator(ui.joinVideo).isVisible())) {
        console.log('BBB did not share the camera by itself, clicking "Share webcam"');
        await page.locator(ui.joinVideo).click({ timeout: 3_000 }).catch(() => undefined);
        nextClick = Date.now() + WEBCAM_PATIENCE_MS;
      }
    }
    await page.waitForTimeout(200);
  }
  throw new Error(`not connected ${JOIN_LIMIT_SECONDS} s after the join started`);
}

async function connectScreenShare(page: Page, deadline: number): Promise<void> {
  await page.locator(ui.startScreenShare).click({ timeout: left(deadline) });
  await page.locator(ui.screenShareJoined).waitFor({ timeout: left(deadline) });
}

/** BBB turns the button back as soon as the share has ended. An answer that does not come proves nothing. */
export async function sharesScreen(page: Page): Promise<boolean> {
  const visible = page.locator(ui.screenShareJoined).isVisible().catch(() => true);
  return Promise.race([visible, new Promise<boolean>((resolve) => { setTimeout(() => resolve(true), 5_000).unref(); })]);
}

/** Names the failed stage: "timeout" alone says nothing about which part of BBB changed. */
async function stage(name: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    throw new Error(`${name}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
}

/** Elements this role must see while no screen is shared. Empty result means all were found. */
async function missingElements(page: Page, role: Role): Promise<string[]> {
  // The camera button changes once the camera runs.
  const expected: (keyof typeof ui)[] = ['ready', role.webcam ? 'webcamJoined' : 'joinVideo'];
  if (role.audio !== 'none') expected.push('audioJoined');
  if (role.audio === 'microphone') expected.push('muteMic');
  if (role.screenshare) expected.push('startScreenShare', 'nextSlide');
  // All at once, so that several missing elements do not use up the time for the join.
  const found = await Promise.all(expected.map((name) =>
    page.locator(ui[name]).first().waitFor({ timeout: PROBE_TIMEOUT_MS }).then(() => true, () => false)));
  return expected.filter((_, i) => !found[i]);
}

export interface JoinOptions {
  /** Also reports expected UI elements that are missing. Only the self-test needs this. */
  probe?: boolean | undefined;
}

/** Resolves when all media of the role are confirmed by the client UI. All stages share one time limit. */
export async function joinMeeting(page: Page, joinUrl: string, role: Role, options: JoinOptions = {}): Promise<string[]> {
  const deadline = Date.now() + JOIN_LIMIT_SECONDS * 1000;
  await stage('open client', async () => {
    await page.goto(joinUrl, { waitUntil: 'domcontentloaded', timeout: left(deadline) });
    await page.locator(ui.ready).waitFor({ timeout: left(deadline) });
  });
  await stage('audio', () => connectAudio(page, role, deadline));
  if (role.audio === 'microphone' && !role.muted) await stage('unmute', () => unmute(page, deadline));
  if (role.webcam) await stage('webcam', () => connectWebcam(page, deadline));
  // Before the screen share, which replaces the presentation and its controls.
  const missing = options.probe ? await missingElements(page, role) : [];
  if (role.screenshare) await stage('screen share', () => connectScreenShare(page, deadline));
  return missing;
}

/** Slide changes are background activity: a failure gets logged and must not end the bot. */
export async function nextSlide(page: Page): Promise<void> {
  await page
    .locator(ui.nextSlide)
    .click({ timeout: 5_000 })
    .catch((err: Error) => console.error(`Slide change failed: ${err.message.split('\n')[0]}`));
}
