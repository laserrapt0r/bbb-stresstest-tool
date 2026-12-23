import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { Page } from 'playwright';
import { joinMeeting } from '../src/bot/client.js';
import { ui } from '../src/bot/selectors.js';
import { JOIN_LIMIT_SECONDS } from '../src/shared/protocol.js';
import { scenarioSchema, type Role } from '../src/shared/scenario.js';

const role = (extra: object): Role => scenarioSchema.parse({
  name: 'x', target: 't', roles: [{ name: 'a', fill: true, ...extra }], load: { mode: 'fixed', usersPerMeeting: 1 },
}).roles[0]!;

/** A page on a simulated clock: opening takes openMs, and only the given elements ever appear. */
function fakePage(openMs: number, visible: string[]): Page {
  const locator = (selector: string) => ({
    first: () => locator(selector),
    isVisible: async () => visible.includes(selector),
    click: async () => undefined,
    waitFor: async () => { if (!visible.includes(selector)) throw new Error('Timeout'); },
  });
  return {
    goto: async (_url: string, { timeout }: { timeout: number }) => {
      if (openMs) mock.timers.tick(Math.min(openMs, timeout));
      if (openMs > timeout) throw new Error(`Timeout ${timeout}ms exceeded`);
    },
    locator,
    waitForTimeout: async (ms: number) => { mock.timers.tick(ms); },
  } as unknown as Page;
}

test('Join: all stages share one time limit, and the error names the stage', async () => {
  mock.timers.enable({ apis: ['Date'] });
  try {
    for (const [openMs, visible, extra, message] of [
      [50_000, [ui.ready], {}, /^audio: not connected 60 s/],
      [30_000, [ui.ready, ui.audioJoined], { audio: 'microphone' }, /^unmute: .* 60 s/],
      [30_000, [ui.ready, ui.audioJoined], { webcam: true }, /^webcam: not connected 60 s/],
      [1e6, [], {}, /^open client: /],
    ] as const) {
      const started = Date.now();
      await assert.rejects(joinMeeting(fakePage(openMs, [...visible]), 'http://x', role(extra)), { message });
      const seconds = (Date.now() - started) / 1000;
      assert.ok(seconds >= JOIN_LIMIT_SECONDS && seconds < JOIN_LIMIT_SECONDS + 1, `${message}: ${seconds} s`);
    }
  } finally {
    mock.timers.reset();
  }
});

test('Join: the self-test names every missing element', async () => {
  const page = fakePage(0, [ui.ready, ui.audioJoined, ui.muteMic]);
  const missing = await joinMeeting(page, 'http://x', role({ audio: 'microphone' }), { probe: true });
  assert.deepEqual(missing, ['joinVideo']);
});
