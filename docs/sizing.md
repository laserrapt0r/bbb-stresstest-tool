# How many resources do the bots need?

[Deutsch](sizing.de.md) · **English**

This document covers CPU and RAM of the **bots**, that is, of the load test tool. The needs of the BBB server are not included.

## Summary

| Test case | CPU usage | RAM usage | CPU to plan | RAM to plan |
|---|---|---|---|---|
| **100 users, all with audio and camera, few talk at the same time** | 34 vCPU | 34 GiB | **52 vCPU** | **42 GiB** |
| **100 users, all with audio and camera, all talk at the same time** | 178 vCPU | 88 GiB | **267 vCPU** | **109 GiB** |
| **1 person shares the screen, 500 listeners without camera** | 158 vCPU | 163 GiB | **237 vCPU** | **204 GiB** |
| Panel: 5 people with camera and voice, 500 listeners | 107 vCPU | 159 GiB | 160 vCPU | 199 GiB |
| Lecture: 1 person with camera and screen, 200 listeners | 69 vCPU | 66 GiB | 103 vCPU | 82 GiB |
| 10 groups of 25 users, all with camera, few talk | 86 vCPU | 85 GiB | 129 vCPU | 106 GiB |
| 100 users with audio only, few talk | 27 vCPU | 32 GiB | 40 vCPU | 41 GiB |
| 100 users with audio only, all talk | 153 vCPU | 80 GiB | 229 vCPU | 100 GiB |

- **All rows are extrapolations.** Meetings with up to 11 users were measured, see [Limits](#limits).
- **Usage** applies to the fast measuring machine. The values **to plan** add 50 % CPU and 25 % RAM for slower server CPUs,
  TURN/TLS and peaks. This reserve is an estimate.
- **Kubernetes reserves more than the planning value**, because every bot gets a fixed limit. See
  [What the cluster reserves](#what-the-cluster-reserves).

## Charts

### A single bot

![CPU and RAM of a bot by received cameras](charts/en-bot.svg)

The shared screen costs far more CPU than several cameras. The number of participants alone changes nothing: From 3 to 20
users without video, a listener stayed at 0.08 vCPU.

### 100 users with audio and camera

![CPU and RAM of all bots of a conference](charts/en-conference.svg)

Cameras have an upper bound: In BBB 4, viewers receive at most 5 at the same time, moderators receive all. Audio has none.
LiveKit sends every talking person to everybody as a separate stream, so the curve rises disproportionately when all talk.

**For realistic conferences:** Give most roles `muted: true` and leave only a few speakers open. Bots with an open microphone
all talk at the same time.

### 500 listeners with a shared screen

![CPU and RAM of all bots of a lecture](charts/en-lecture.svg)

The need grows evenly with the number of listeners, 0.31 vCPU and 333 MiB each.

## Measurements per bot

| Role | Average CPU | CPU P95 | Average RAM | CPU peak while joining |
|---|---|---|---|---|
| Listener, no video | 0.09 vCPU | 0.13 vCPU | 280 MiB | 0.65 vCPU |
| Listener, 5 cameras | 0.16 vCPU | 0.17 vCPU | 301 MiB | 0.65 vCPU |
| Listener, shared screen | 0.31 vCPU | 0.35 vCPU | 333 MiB | 0.78 vCPU |
| Speaker without camera | 0.21 vCPU | 0.27 vCPU | 312 MiB | 0.78 vCPU |
| Microphone and camera, receives 5 cameras | 0.34 vCPU | 0.39 vCPU | 347 MiB | 0.81 vCPU |
| Presenter with microphone and screen | 0.69 vCPU | 0.77 vCPU | 499 MiB | 1.25 vCPU |
| Each further person talking at the same time | +0.013 vCPU | | +5 MiB | |

**Join storm:** If 500 users join at the same moment, they briefly need about 390 vCPU together. With `joinPerSecond: 1`, only a
few joins overlap and the peak does not matter.

## What the cluster reserves

The bot size is request and limit at once. `bot.cpu` and `bot.memory` apply to all roles, `roles[].cpu` and `roles[].memory`
override them for one role. With a single size for all bots, the result is:

| Test case | Recommended per bot | Reserved | With the defaults (2 vCPU, 3 GiB) |
|---|---|---|---|
| 100 users with camera, few talk | `cpu: 1500m`, `memory: 1Gi` | 150 vCPU, 100 GiB | 200 vCPU, 300 GiB |
| 100 users with camera, all talk | `cpu: "4"`, `memory: 2Gi` | 400 vCPU, 200 GiB | too small |
| 1 screen, 500 listeners | `cpu: 1500m`, `memory: 1Gi` | 752 vCPU, 501 GiB | 1002 vCPU, 1503 GiB |

At 1500m, a node with 32 vCPU holds about 20 bots. 501 bots need 26 such nodes, or 34 with the defaults.

### Own size per role

For lectures, smaller pods for the listeners pay off:

| Test case | Presenter or panel | Listeners | Reserved | Instead of |
|---|---|---|---|---|
| 1 screen, 500 listeners | `cpu: "2"`, `memory: 1Gi` | `cpu: "1"`, `memory: 768Mi` | 502 vCPU, 376 GiB | 752 vCPU, 501 GiB |
| Panel with 5 cameras, 500 listeners | `cpu: 1500m`, `memory: 1Gi` | `cpu: 750m`, `memory: 768Mi` | 383 vCPU, 380 GiB | 758 vCPU, 505 GiB |

```yaml
roles:
  - { name: presenter, count: 1, moderator: true, audio: microphone, screenshare: true, cpu: "2", memory: 1Gi }
  - { name: listener, fill: true, audio: listen, cpu: "1", memory: 768Mi }
```

The listener sizes are derived from the measurements per bot and were **not tested with these limits**. Too much throttling makes
the step invalid, so check at a small size first and enlarge the listeners if needed.

### Notes on the size

- **RAM:** 1 GiB instead of 3 GiB is enough for both common cases.
- **CPU:** A run with 7 camera users also passed with `cpu: "1"` and `memory: 1Gi`, but was already throttled in 6 % of the
  periods (limit: 10 %). That is too tight on slower CPUs.
- **Check:** Before the large run, run the same scenario with 20 to 30 users. If *Bot CPU P95* stays below 60 %, `bot.cpu` can be
  smaller. Above 85 % the step becomes invalid.

## How it was measured

- **Setup:** BBB 4.0.8 with LiveKit and default settings, Chromium from Playwright 1.66.1, Ryzen 9 8945HS, VM with 12 vCPU. The
  measured bot ran alone in a container with its own counters (cgroup). BBB and the other participants are therefore not
  included, although everything ran on one machine.
- **RAM** is the working set, which Kubernetes uses for its decisions as well.
- **Test media:** Camera 640x360, about 7 frames per second at the receiver. Screen about 15 frames per second.
- **Raw data and scripts:** [dev/bot-resources/](../dev/bot-resources/). `measure.py` measures, `charts.py` holds the model and
  draws the charts.

### Limits

- **Extrapolation:** Measured were conferences with up to 11 users, up to 10 people talking at once and lectures with up to 7
  listeners. Larger values continue the trend in a straight line.
- **Largest uncertainty:** *All talk at the same time*. At 8 and 11 users the measuring machine was busier, so the values may be too
  high. Whether the trend holds up to 100 was not tested.
- **Media path:** Direct UDP. A proxy and TURN/TLS add CPU for the encryption.
- **BBB 3 and changed settings:** Not measured. More cameras per page or a higher camera quality cost more.
