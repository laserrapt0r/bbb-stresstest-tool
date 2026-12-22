// Runs in the bot image. Fills a real BBB meeting with cheap users (one Chromium, many pages) and
// acts as a tiny controller for the one bot under test, which runs the unmodified bot code.
// measure.py drives it: one JSON command per line on stdin, one JSON answer per line on stdout.
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { BbbClient } from '/app/dist/shared/bbbApi.js';
import { joinUserdata } from '/app/dist/bot/userdata.js';
import { joinMeeting } from '/app/dist/bot/client.js';

// The bot code logs as well, and stdout belongs to the answers.
const answer = (line) => process.stdout.write(`${line}\n`);
console.log = console.error;

const bbb = new BbbClient({ apiUrl: process.env.API_URL, secret: process.env.API_SECRET, checksum: 'sha256' });
const role = (r) => ({ name: 'crowd', moderator: false, audio: 'listen', muted: false, webcam: false, screenshare: false, ...r });
const media = '/app/media';
const args = [
  '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  `--use-file-for-fake-video-capture=${media}/video.y4m`, `--use-file-for-fake-audio-capture=${media}/speech.wav`,
  '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required', '--disable-gpu',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
];
let meeting; let users = 0; let browser; let probe; let samples = [];

const joinUrl = (r) => bbb.signedUrl('join', {
  fullName: `${r.name}-${users}`, meetingID: meeting, password: r.moderator ? 'mod' : 'att', userID: `u${users++}`, redirect: 'true', ...joinUserdata(r),
});

createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  const hb = JSON.parse(body);
  let command = { command: 'wait', pollMs: 500 };
  if (probe) {
    probe.state = hb.state; probe.error = hb.error; probe.joinSeconds = hb.joinSeconds;
    if (hb.sample) samples.push(hb.sample);
    command = probe.sent ? { command: 'continue', pollMs: 5000 }
      : { command: 'join', pollMs: 5000, assignment: { joinUrl: joinUrl(probe.role), role: probe.role, network: { ignoreTlsErrors: true } } };
    probe.sent = true;
  }
  res.setHeader('content-type', 'application/json').end(JSON.stringify(command));
}).listen(9009, '127.0.0.1');

const commands = {
  async meeting({ params }) {
    meeting = `measure-${Date.now()}`; users = 0; probe = undefined;
    await browser?.close();
    browser = await chromium.launch({ headless: true, args });
    await bbb.create({ name: 'Measurement', meetingID: meeting, moderatorPW: 'mod', attendeePW: 'att', record: 'false', duration: '60', ...params });
  },
  /** Joins in small groups: a join storm would only slow the server down. The first user comes alone and becomes presenter. */
  async add({ roles }) {
    for (let i = 0, size; i < roles.length; i += size) {
      size = users === 0 ? 1 : 3;
      await Promise.all(roles.slice(i, i + size).map(async (given) => {
        const r = role(given);
        const context = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'], viewport: { width: 640, height: 480 } });
        await joinMeeting(await context.newPage(), joinUrl(r), r);
      }));
    }
  },
  async probe({ role: given }) { probe = { role: role({ name: 'probe', ...given }), sent: false }; },
  async state() { return { state: probe?.state, error: probe?.error, joinSeconds: probe?.joinSeconds }; },
  async samples() { const taken = samples; samples = []; return { samples: taken }; },
  async info() { return { info: await bbb.getMeetingInfo(meeting) }; },
  async end() { await bbb.end(meeting, 'mod'); await browser?.close(); browser = undefined; },
};

for await (const line of createInterface({ input: process.stdin })) {
  const { cmd, ...rest } = JSON.parse(line);
  try { answer(JSON.stringify({ ok: true, ...(await commands[cmd](rest)) })); }
  catch (err) { answer(JSON.stringify({ ok: false, error: String(err).split('\n')[0] })); }
}
process.exit(0);
