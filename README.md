# BBB Stress Test Tool

[Deutsch](README.de.md) · **English**

Load tests for BigBlueButton with real Chromium clients. The tool creates meetings through the BBB API,
lets bots join as Kubernetes pods and finds out at which user count the quality breaks down. You control it
through a web UI or the REST API.

## How it works

```text
Browser ──> Controller (web UI and API, 1 pod) ──> BBB API or Scalelite
                │ creates one job per bot size
                ▼
        Bot pods (1 Chromium each) ──> Forward proxy ──> BBB client, TURN
                │ heartbeat with WebRTC measurements
                └──> Controller
```

- **No capacity calculation per node:** Each bot is a pod with fixed resources, Kubernetes places them on the
  nodes.
- **Bots do not know the API secret:** The controller signs the join links.
- **Safety nets:** Without a controller, bots exit on their own after 120 seconds. The job has a hard time
  limit, and BBB ends the meetings through the `duration` parameter.

## Scenarios

Each role has a fixed count or fills the rest of the meeting (`fill: true`).

```yaml
name: Screen share + 1 camera, growing audience
target: testserver
meetings: 1
roles:
  - { name: presenter, count: 1, moderator: true, audio: microphone, screenshare: true }
  - { name: camera, count: 1, audio: listen, webcam: true }
  - { name: listener, fill: true, audio: listen }
load: { mode: steps, startUsers: 10, stepUsers: 10, maxUsers: 100, joinPerSecond: 1, holdSeconds: 180 }
```

Templates are in [scenarios/](scenarios/). You can change every value in the UI except the description and `nextSlideEverySeconds`, which both survive saving. The UI is available in English
and German, follows the browser language and can be switched at the top right. Run logs, reasons and API errors
come from the server, and `language` (`de` or `en`, default `en`) in the configuration sets their language.

| Field | Meaning |
|---|---|
| `load.mode: steps` | Raises the user count step by step and stops at the first violated limit |
| `load.mode: meetings` | Adds meetings of the same size step by step, see below |
| `load.mode: fixed` | Holds a fixed load for the measuring time |
| `meeting.createParams` | Parameters for `/create`, e.g. `audioBridge`, `cameraBridge`, `screenShareBridge` in v4 |
| `meeting.presentationFile` | File sent along when creating the meeting (name and Base64, a file picker in the UI) |
| `meeting.presentationUrl` | Alternative to the file: a URL BBB fetches itself. BBB rejects private addresses |
| `roles[].muted` | Keeps the microphone muted. The default is unmuted, otherwise the audio mixing load is missing |
| `roles[].nextSlideEverySeconds` | The presenter moves to the next slide in this interval, up to the last slide |
| `roles[].screenshare` | Exactly one user per meeting (`count: 1`), because BBB has only one presenter |
| `roles[].cpu`, `roles[].memory` | Bot size of this role, e.g. for smaller listeners. Without a value, `bot` applies |
| `slo` | Limits per step, optionally with Prometheus queries |
| `bot` | CPU, RAM and `/dev/shm` per bot, the default for all roles |

### How many meetings at the same time?

`load.mode: meetings` tells how many meetings of one size the server carries at the same time. Here, `meetings` is the maximum:

```yaml
meetings: 30
load: { mode: meetings, usersPerMeeting: 10, startMeetings: 5, stepMeetings: 5, joinPerSecond: 2, holdSeconds: 180 }
```

The run measures 5, 10, 15 up to 30 meetings and ends at the first violated limit. The result reads, for example, "Stable up to
20 meetings with 10 users each". Each step creates its own meetings. If BBB can no longer do that under load, this counts
as the limit as well. Templates: `meetings-teams-10.yaml` and `meetings-seminars-20.yaml`.

All bots start before the first step. The cluster therefore needs room for the maximum from the beginning, here 300 bots.

### Result of a step

| Result | Meaning |
|---|---|
| passed | All limits were met |
| limit | A limit was violated, expected media is missing, or BBB reports other participant or camera counts. The run ends |
| invalid | The measurement is not usable: bots were overloaded or crashed, a Prometheus value is missing, or the BBB API does not answer although all values are good. The step says nothing about BBB |

Four rules keep a problem from disappearing in the average:

- **Bots without media:** Every bot that receives no audio or video although somebody sends it is counted. A shared
  screen is checked on its own, so running cameras cannot hide its loss. More than
  `slo.maxNoMediaPct` (default 2 %) violate the limit.
- **Bots with bad quality:** Bots with too much loss or too many freezes of their own are counted as well. More than
  `slo.maxAffectedPct` (default 5 %) violate the limit.
- **Senders:** If the presenter is missing, the step does not pass. If the presenter is overloaded, the step is invalid, even if
  all listeners run smoothly. The same applies to cameras and speakers as long as there are at most five per meeting. With more,
  a single one carries little weight and counts like any other bot. The same holds with so many meetings that even the loss of a
  whole one would stay within `slo.maxNoMediaPct`, so from 50 on.
- **Participant count:** Differences to the BBB API are only tolerated within `slo.maxJoinFailurePct`.

A join lasts until all media of the role are connected. 95 % of the joins have to finish within `slo.maxJoinP95Seconds`
(default 15 s). After 60 s a bot gives up, which counts as a failed join, and the report names the stage it was stuck in.

In BBB 3 and 4, `getMeetingInfo` reports `listenerCount` 0 and counts pure listeners as voice participants. The
tool therefore only checks participants and cameras.

Server load enters the evaluation as a Prometheus rule:

```yaml
slo:
  prometheus:
    - name: BBB CPU %
      query: 100 - avg(rate(node_cpu_seconds_total{mode="idle",instance=~"bbb-test.*"}[1m])) * 100
      max: 85
```

## Reports and results

### Control tool

![Scenario form of the web UI](docs/screenshots/en-scenario.png)

### One run

The report starts with the answer: how many users were stable, what set the limit, and how reliable is the result? Below follow:

- **Limits per step:** A table shows how close each measure came to its limit.
- **Charts across the load steps:** The tightest measures come first, the rest is collapsed. A dashed line marks the limit, a ring
  marks a step that violated it. The pointer or the arrow keys show the values.
- **Course over time:** Gray areas are the measuring windows.
- **Test setup and details:** Roles, bot sizes, all measurements and the log.

![Result of a run with charts and log](docs/screenshots/en-run.png)

- **HTML report:** One self-contained file with all data, charts and the log. It works offline and prints well, and
  can be attached to a ticket or mail.
- **CSV:** The step values for Excel or LibreOffice.
- **Prometheus rules:** Each rule from `slo.prometheus` gets its own chart.
- **Single load step:** A run in `fixed` mode has no charts across load steps, but shows the course over time.

![Downloaded HTML report](docs/screenshots/en-report.png)

### Comparing runs

Select 2 to 8 runs and choose *Compare selection*. All runs share one chart per measure, each with its own color and
marker shape. A limit is only drawn if all compared runs share it. The comparison is available as an HTML report too.

![Comparison of two runs](docs/screenshots/en-compare.png)

### Test series

A series runs saved scenarios one after the other with a pause in between. Before the first run, all scenarios are
checked, so a broken one does not fail after hours. By default, a series ends when a run ends with an error. *Limit
found* and *invalid* do not stop it. Afterwards, *Compare runs* opens the comparison.

![Test series form](docs/screenshots/en-series.png)

With `backend.type: external`, bots must be started for each run of a series, which is meant for tests. On Kubernetes
the controller does this by itself.

The screenshots use invented sample data from [dev/screenshots/](dev/screenshots/), not measurements.

### Prometheus and Grafana

`/metrics` delivers rolling values of the last minute per run, with the labels `run`, `scenario` and `target`. The
values exist while a run is active and for 30 seconds after it.

| Metric | Meaning |
|---|---|
| `bbb_stress_users_per_meeting` | Current load step |
| `bbb_stress_stable_users` | Highest step that passed |
| `bbb_stress_meetings`, `bbb_stress_stable_meetings` | The same for the number of meetings |
| `bbb_stress_bots{state}` | Bots by state |
| `bbb_stress_audio_loss_percent`, `bbb_stress_video_loss_percent` | Packet loss |
| `bbb_stress_jitter_p95_milliseconds`, `bbb_stress_rtt_p95_milliseconds` | Jitter and round trip time |
| `bbb_stress_freezes_per_minute` | Video freezes per stream and minute |
| `bbb_stress_join_p95_seconds`, `bbb_stress_join_failure_percent` | Joins |
| `bbb_stress_bot_cpu_p95_percent`, `bbb_stress_bot_throttled_p95_percent` | Load of the generators |

The chart contains a [Grafana dashboard](deploy/helm/bbb-stress-tool/dashboards/bbb-stress.json) with these values and
the BBB server's CPU and network from the node exporter on one timeline. To install it:

```sh
helm upgrade --install bbb-stress deploy/helm/bbb-stress-tool -n NAMESPACE --reuse-values \
  --set serviceMonitor.enabled=true \
  --set grafanaDashboard.enabled=true --set grafanaDashboard.namespace=cattle-dashboards
```

The Grafana sidecar picks up ConfigMaps with the label `grafana_dashboard: "1"`. Alternatively, import the JSON file by
hand. With `grafanaUrl: https://grafana.example.org/d/bbb-stress` in the configuration, each run gets an *Open in
Grafana* link with the matching time range and run.

## Self-test and selector check

### Self-test

Before many pods start, two bots prove the whole path to a target. The self-test takes about a minute and runs on
*Self-test* in the UI. Start and series run it first by default, and if it fails, no load test starts.

| Check | What it proves |
|---|---|
| Bots started, meeting created | Pods run, API URL, secret and proxy work |
| Join through the BBB client | The client loads, the stage in the error names the failed spot |
| UI elements found | The selectors of the bots match this server |
| Audio and video received | Media really flows in both directions |
| BBB reports participants/cameras | The server sees the bots as expected |
| Media path | With `webrtcIpPolicy` set, only `relay` counts as passed |
| Bot CPU | The bots have enough resources |

![Result of a self-test](docs/screenshots/en-selftest.png)

### Selector check

BBB changes its client between releases. `scripts/check-selectors.mjs` compares the selectors and join parameters of
the bots with BBB's official Playwright tests, without needing a server:

```sh
node scripts/check-selectors.mjs                 # newest stable release of each line from 3.0 on
node scripts/check-selectors.mjs v3.0.44 v4.0.8  # specific releases
```

It exits with an error if something is missing. [.github/workflows/selector-check.yml](.github/workflows/selector-check.yml)
runs it every Monday and when the selectors change. The selectors live in [src/bot/selectors.ts](src/bot/selectors.ts).

## Networks without UDP

Media runs over TURN through the forward proxy. Configure it per target:

```yaml
targets:
  testserver:
    apiUrl: https://scalelite.example.org/bigbluebutton/api
    secret: SECRET
    proxy:
      server: http://proxy.example.org:3128
      # username and password are optional
    webrtcIpPolicy: disable_non_proxied_udp
```

Tested with the real client in a network whose only way out was a Squid proxy:

| Version | Media path | Ports at the proxy | Server change |
|---|---|---|---|
| BBB 4.0.1 (LiveKit) | `relay/tls` | 443 | None, the built-in TURN was enough |
| BBB 3.0.40 (mediasoup, FreeSWITCH) | `relay/tls` | 443 | None, the built-in TURN was enough |

Requirements:

1. **BBB offers TURN over TLS:** A default `bbb-install` provides `turns:HOST:443` in both versions. Check this if
   your server uses a custom setup. The self-test shows the media path.
2. **The proxy allows CONNECT:** The hosts of BBB, Scalelite and TURN and their ports must be allowed, also for
   ports other than 443.
3. **No TLS inspection:** The proxy must not break open TURN connections. This was not tested and is likely to
   cause problems.
4. **Enough tunnels:** Each WebRTC connection uses its own CONNECT tunnels. In a run with only 4 users, Squid
   logged about 60 to 75 tunnels, and in BBB 3 each received video stream has its own connection. Large
   meetings need a proxy sized accordingly.

**Limits of this measurement:** Proxy and TURN become part of the tested path and can be the bottleneck
themselves. TCP hides packet loss, so freezes, RTT and server load matter more there than the loss rate. The
report shows the media path per step. For pure capacity statements about BBB, opening UDP is more meaningful.

## Scalelite and PILOS

- **Direct BBB server:** This is the clearest measurement of the limit of one server.
- **Scalelite:** `apiUrl` points to Scalelite and `secret` is the `LOADBALANCER_SECRET`. Scalelite picks the
  server, so several meetings spread across the pool.
- **PILOS:** Not needed and not tested, because the tool uses the BBB API directly.

## BBB 3 and BBB 4

The bot selectors come from the official Playwright tests and were checked against real servers with v3.0.40 and
v4.0.1. They live only in [src/bot/selectors.ts](src/bot/selectors.ts). v3 and v4 are not directly comparable, because
v4 uses LiveKit instead of mediasoup and FreeSWITCH by default. For a fair comparison, a v4 scenario can select
the old media path through `createParams`:

```yaml
meeting:
  createParams:
    audioBridge: bbb-webrtc-sfu
    cameraBridge: bbb-webrtc-sfu
    screenShareBridge: bbb-webrtc-sfu
```

## Deployment from Git

**Azure:** [docs/azure.md](docs/azure.md) describes the way without a cluster of your own. A workflow creates everything, tests, keeps
the report and deletes everything again. The following steps apply to an existing cluster.

### 1. Build the images

```sh
docker build --target controller -t REGISTRY/bbb-stress/controller:0.6.0 .
docker build --target bot -t REGISTRY/bbb-stress/bot:0.6.0 .
docker push REGISTRY/bbb-stress/controller:0.6.0
docker push REGISTRY/bbb-stress/bot:0.6.0
```

### 2. Create the configuration as a secret

Secrets do not belong in the repo. Template:

```yaml
adminToken: "<openssl rand -hex 24>"
language: en
maxBotsPerRun: 2500             # at most this many bots per run
botStartTimeoutSeconds: 1200    # time the bot pods may take to start
prometheusUrl: http://prometheus.example:9090
targets:
  testserver:
    apiUrl: https://bbb-test.example.org/bigbluebutton/api
    secret: "<bbb-conf --secret>"
    checksum: sha256
    proxy: { server: http://proxy.example.org:3128 }
    webrtcIpPolicy: disable_non_proxied_udp
```

```sh
kubectl -n NAMESPACE create secret generic bbb-stress-config --from-file=config.yaml
```

If BBB uses a certificate of an internal CA, add the CA as a secret with the key `ca.crt` and reference it through
`caSecret`. For the bots, each target has `ignoreTlsErrors: true`.

### 3. Install the chart

```sh
helm upgrade --install bbb-stress deploy/helm/bbb-stress-tool -n NAMESPACE \
  --set existingSecret=bbb-stress-config \
  --set image.controller=REGISTRY/bbb-stress/controller:0.6.0 \
  --set image.bot=REGISTRY/bbb-stress/bot:0.6.0 \
  --set ingress.enabled=true --set ingress.host=bbb-stress.example.org
```

A changed configuration restarts the controller, which ends a running test. With `existingSecret`, restart it yourself after a change:
`kubectl -n NAMESPACE rollout restart deployment/bbb-stress`.

In Rancher, you can also add the chart through a Git repository under *Apps → Repositories*.

**Uninstalling:** `helm uninstall` also deletes the volume with all runs and saved scenarios. Download the reports before.

**Bot settings:** Image, node pool, tolerations, pull secrets and the internal address of the controller come from the Helm
values, also with `existingSecret`. A `backend` block or `publicUrl` in the secret overrides them. A secret from version 0.3
still contains `backend.image`, so adjust it, otherwise the old bot image keeps starting.

### Cluster permissions

The tool only needs rights in its own namespace: creating and deleting jobs and reading ResourceQuotas. All pods
follow the `restricted` profile with `readOnlyRootFilesystem`. Chromium runs with `--no-sandbox`, as the official
BBB tests do, and only opens the configured BBB server.

### Recommendations for meaningful measurements

- **Dedicated nodes:** Reserve a pool with `bots.nodeSelector` and `bots.tolerations`.
- **Plan the size:** [docs/sizing.md](docs/sizing.md) has measurements per role, charts and extrapolations, e.g. for 100 users with
  camera or 500 listeners. `bot.cpu: 1500m` and `bot.memory: 1Gi` are enough for most tests.
- **Calibrate:** Before large runs, run the same scenario at a small size and adjust `bot.cpu`.
- **Size per role:** With `roles[].cpu` and `roles[].memory`, many listeners get smaller pods than the presenter. The controller
  creates one job per size. The controller and bot images must have the same version.
- **Host load:** `bot.cpu` as request and limit protects the measurement, but the tool only sees the CPU of its own
  container. It does not detect an overbooked node, so watch the node metrics in Grafana as well.
- **Join rate:** Keep the rate low unless you test a join storm on purpose. Otherwise join load and steady load mix
  in the measurement.

### Bots from another cluster

With `backend.type: external`, the controller starts no pods. Bots can then run anywhere and only need
`CONTROLLER_URL`, `RUN_ID` and `BOT_TOKEN`. The controller must be reachable through an ingress with TLS.
`POST /api/runs` returns the token. Bot sizes from the scenario have no effect here.

## Status

**Version 0.6** adds Azure test runs, more scenarios, a new report and stricter rules for the verdict. Checked with tests and simulated
bots. A run in Azure or against a real BBB server is still pending.

**Version 0.5** adds the bot size per role. Type check and tests pass, a run in a cluster is still pending.

**Version 0.4** was tested against a real server with BBB 4.0.8: self-test, conferences with 5 and 7 bots and a crashed bot, directly
over UDP. For BBB 3.0.44, only the selectors and join parameters were checked so far.

**Version 0.3** was tested against real servers with BBB 3.0.40 and 4.0.1 with up to 6 bots, directly and through a forward proxy
without a direct route. The self-test also ran there, including a target with a wrong secret. PDF upload and slide changes were tested on 4.0.1 only.

Not tested yet:

- Operation on a real Kubernetes cluster. The chart was only checked statically, and the `restricted` constraints
  were reproduced in containers. This includes the Grafana dashboard, which was never loaded into a real Grafana.
- Reports, comparison, test series and `/metrics` were tested against `fake-bbb` only, not against a real BBB server.
- Large runs, Scalelite, proxy authentication and TLS inspection at the proxy.
- Slide changes on BBB's default PDF: In the only run, the slide stayed on page 1. On a custom PDF it worked.

## Development

Everything runs in containers, nothing gets installed locally. `node_modules` lives in a Podman volume.

```sh
dev/node.sh npm install --ignore-scripts
dev/node.sh npm test
dev/node.sh npm run typecheck
dev/check-chart.sh                 # check the chart statically
dev/e2e.sh "$PWD/dev/e2e-config.yaml" dev/e2e-scenario.json 3   # run against fake-bbb
dev/e2e-series.sh "$PWD/dev/e2e-config.yaml" dev/e2e-scenario.json   # test series against fake-bbb
dev/screenshots/run.sh             # check the web UI, write docs/screenshots
dev/node.sh node scripts/check-selectors.mjs v3.0.44 v4.0.8   # compare the selectors with BBB's tests (needs git without versions)
dev/proxy-spike/run.sh             # WebRTC through a forward proxy
python3 dev/bot-resources/charts.py   # charts and table of the sizing document
```

`fake-bbb` validates checksums and uses real WebRTC, but it does not replace a BBB server. It only proves the
tool chain.
