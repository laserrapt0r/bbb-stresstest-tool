#!/usr/bin/env python3
"""Measures CPU and memory of a single bot against a real BBB server.

Run as root on a Docker host with cgroup v2, best on the BBB test server itself or right next to it:
  API_URL=https://HOST/bigbluebutton/api API_SECRET=... python3 measure.py BOT_IMAGE out.json
The bot under test runs alone in its container with the limits below, so the cgroup counters are exact.
"""
import json, os, subprocess, sys, tempfile, time
from pathlib import Path

IMAGE, OUT = sys.argv[1], sys.argv[2]
HERE = Path(__file__).resolve().parent
CPUS, MEMORY = os.environ.get("BOT_CPUS", "4"), os.environ.get("BOT_MEMORY", "4g")
SETTLE, HOLD = 12, 45
CAMERAS = {"webcam": True, "audio": "none"}
HOST = {"audio": "none", "moderator": True, "name": "host"}  # first in the room, so the bot is not the presenter
SPEAKER = {"audio": "microphone", "name": "speaker"}
SCREEN = {"audio": "none", "moderator": True, "screenshare": True, "name": "screen"}
# Only moderators receive cameras, so the crowd itself stays cheap and the bot sees all of them.
PARAMS = {"webcamsOnlyForModerator": "true"}
LISTENER = {"audio": "listen", "moderator": True}

CONFERENCE = {"audio": "microphone", "webcam": True}

# (series, role of the bot, crowd before it joins, [(x, crowd added before this point)], /create parameters)
SESSIONS = [
    ("cameras", LISTENER, [HOST, SPEAKER], [(n, [CAMERAS] * d) for n, d in ((0, 0), (1, 1), (2, 1), (3, 1), (5, 2), (8, 3), (12, 4))]),
    ("cameras+screen", LISTENER, [SCREEN, SPEAKER], [(n, [CAMERAS] * d) for n, d in ((0, 0), (2, 2), (5, 3))]),
    ("users", LISTENER, [HOST, SPEAKER], [(n, [{}] * d) for n, d in ((3, 0), (7, 4), (13, 6), (20, 7))]),
    # Everybody talks and shows the camera. x counts all users. Cameras reach everybody, as in a normal meeting.
    ("conference", CONFERENCE, [CONFERENCE], [(n, [CONFERENCE] * d) for n, d in ((2, 0), (4, 2), (6, 2), (8, 2), (11, 3))], {}),
    # The same with only one person talking, like most real conferences.
    ("conference-muted", {**CONFERENCE, "muted": True}, [SPEAKER], [(n, [{**CONFERENCE, "muted": True}] * d) for n, d in ((2, 0), (5, 3), (8, 3), (11, 3))], {}),
    # LiveKit forwards every voice as a stream of its own. x counts the others that talk at the same time.
    ("talkers", {"audio": "microphone"}, [HOST, SPEAKER], [(n, [SPEAKER] * d) for n, d in ((1, 0), (5, 4), (10, 5), (20, 10), (30, 10))]),
    # One person shares the screen and talks, all others watch. x counts all users.
    ("audience", {}, [{**SCREEN, "audio": "microphone"}], [(n, [{}] * d) for n, d in ((2, 0), (8, 6), (15, 7), (25, 10))], {}),
    ("role:microphone", {"audio": "microphone"}, [HOST, SPEAKER], [(0, [])]),
    ("role:camera", {"audio": "listen", "webcam": True}, [HOST, SPEAKER], [(0, [])]),
    ("role:presenter", {"audio": "microphone", "moderator": True, "screenshare": True}, [{}], [(0, [])]),
]


DOCKER = os.environ.get("DOCKER", "docker").split()


def docker(*args):
    return subprocess.run([*DOCKER, *args], check=True, capture_output=True, text=True).stdout.strip()


class Crowd:
    def __init__(self):
        subprocess.run([*DOCKER, "rm", "-f", "measure-crowd"], capture_output=True)
        self.p = subprocess.Popen(
            [*DOCKER, "run", "--memory", "5g", "--cpus", "8", "--rm", "-i", "--name", "measure-crowd", "--network", "host", "--shm-size", "2g",
             "-e", "API_URL", "-e", "API_SECRET", "-e", "NODE_TLS_REJECT_UNAUTHORIZED=0", "-e", "NODE_NO_WARNINGS=1",
             "-v", f"{HERE}/crowd.mjs:/app/crowd.mjs:ro", IMAGE, "node", "/app/crowd.mjs"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def __call__(self, cmd, **args):
        self.p.stdin.write(json.dumps({"cmd": cmd, **args}) + "\n"); self.p.stdin.flush()
        answer = json.loads(self.p.stdout.readline())
        if not answer.pop("ok"):
            raise RuntimeError(f"{cmd}: {answer['error']}")
        return answer


class Cgroup:
    def __init__(self, container):
        pid = docker("inspect", "-f", "{{.State.Pid}}", container)
        self.dir = Path("/sys/fs/cgroup") / Path(f"/proc/{pid}/cgroup").read_text().split("::/")[1].strip()

    def read(self):
        kv = lambda name: dict(l.split() for l in (self.dir / name).read_text().splitlines())
        cpu, mem = kv("cpu.stat"), kv("memory.stat")
        # Same formula as the kubelet's working set, the value that decides about evictions.
        working = int((self.dir / "memory.current").read_text()) - int(mem["inactive_file"])
        return time.time(), int(cpu["usage_usec"]) / 1e6, working / 2**20, int(cpu["nr_periods"]), int(cpu["nr_throttled"])

    def record(self, seconds):
        rows = [self.read()]
        while rows[-1][0] - rows[0][0] < seconds:
            time.sleep(1); rows.append(self.read())
        return rows


def summary(rows):
    cores = [(b[1] - a[1]) / (b[0] - a[0]) for a, b in zip(rows, rows[5:])]  # sliding 5 s windows, like the heartbeats
    cores.sort()
    periods = rows[-1][3] - rows[0][3]
    return {
        "cpu": round((rows[-1][1] - rows[0][1]) / (rows[-1][0] - rows[0][0]), 3),
        "cpuP95": round(cores[min(len(cores) - 1, int(0.95 * len(cores)))], 3) if cores else None,
        "memMiB": round(sum(r[2] for r in rows) / len(rows)),
        "memMaxMiB": round(max(r[2] for r in rows)),
        "throttledPct": round(100 * (rows[-1][4] - rows[0][4]) / periods, 1) if periods else 0,
    }


def session(crowd, name, role, before, points, params=PARAMS):
    crowd("meeting", params=params)
    crowd("add", roles=before)
    subprocess.run([*DOCKER, "rm", "-f", "measure-bot"], capture_output=True)
    # On disk like the emptyDir of the job: a tmpfs would count the browser profile as memory.
    tmp = tempfile.mkdtemp(prefix="measure-", dir="/var/tmp"); os.chmod(tmp, 0o1777)
    docker("run", "-d", "--name", "measure-bot", "--network", "host", "--cpus", CPUS, "--memory", MEMORY, "--memory-swap", MEMORY,
           "--shm-size", "512m", "--read-only", "-v", f"{tmp}:/tmp", "--cap-drop", "ALL",
           "-e", "CONTROLLER_URL=http://127.0.0.1:9009", "-e", "RUN_ID=x", "-e", "BOT_TOKEN=x", IMAGE)
    group = Cgroup("measure-bot")
    time.sleep(4)
    crowd("probe", role=role)
    rows, state = [group.read()], {}
    while state.get("state") not in ("joined", "failed", "lost") and time.time() - rows[0][0] < 240:
        time.sleep(1); rows.append(group.read()); state = crowd("state")
    if state.get("state") != "joined":
        raise RuntimeError(f"{name}: {state}")
    join = {"seconds": round(state["joinSeconds"], 1), **summary(rows)}
    for x, added in points:
        if added:
            crowd("add", roles=added)
        time.sleep(SETTLE); crowd("samples")
        result = summary(group.record(HOLD))
        got = crowd("samples")["samples"]
        info = crowd("info")["info"]
        yield {"series": name, "x": x, **result, "join": join, "streams": max((s["videoStreams"] for s in got), default=0),
               "fps": round(sum(s["framesDecoded"] for s in got) / max(1, len(got)) / 5, 1), "participants": info["participantCount"],
               "videos": info["videoCount"], "load1": os.getloadavg()[0]}
    crowd("end"); docker("rm", "-f", "measure-bot")


results, crowd = [], Crowd()
only = os.environ.get("ONLY", "").split(",") if os.environ.get("ONLY") else None
for spec in SESSIONS:
    if only and spec[0] not in only:
        continue
    try:
        for point in session(crowd, *spec):
            results.append(point); print(json.dumps(point), flush=True)
    except Exception as err:  # one failed role must not lose the other measurements
        print(f"FAILED {spec[0]}: {err}", flush=True)
        try: crowd("end")
        except Exception: pass
    Path(OUT).write_text(json.dumps(results, indent=1))
