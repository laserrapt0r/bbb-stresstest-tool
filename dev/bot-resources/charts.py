#!/usr/bin/env python3
"""Draws the charts of docs/sizing.md and prints its table: python3 dev/bot-resources/charts.py

The numbers come from measure.py (BBB 4.0.8, Ryzen 9 8945HS, one bot in its own container, direct UDP).
Everything beyond the measured range is an extrapolation and drawn dashed.
"""
from pathlib import Path

OUT = Path(__file__).resolve().parents[2] / "docs" / "charts"
# x: (vCPU, MiB) per bot, averages over 45 s
CAMERAS = {0: (.087, 280), 1: (.153, 284), 2: (.122, 290), 3: (.131, 296), 5: (.156, 301), 7: (.148, 322), 10: (.175, 338)}
SCREEN = {0: (.314, 333), 2: (.367, 332), 4: (.476, 340)}
CONFERENCE = {2: (.238, 317), 4: (.287, 327), 6: (.344, 347), 8: (.495, 387), 11: (.589, 434)}
TALKER = (.0134, 5.2)  # each further person talking at the same time, from the series "talkers"
VIEWER, PRESENTER, MICROPHONE = SCREEN[0], (.691, 499), (.212, 312)
CPU_PLAN, MEM_PLAN = 1.5, 1.25  # reserve for slower server CPUs, TURN/TLS and peaks: an estimate


def talk(n):
    """Per bot, everybody talks and shows the camera."""
    xs = sorted(CONFERENCE)
    if n >= xs[-1]:
        return tuple(b + s * (n - xs[-1]) for b, s in zip(CONFERENCE[xs[-1]], TALKER))
    lo = max((x for x in xs if x <= n), default=xs[0]); hi = min(x for x in xs if x >= max(n, xs[0]))
    f = (n - lo) / (hi - lo) if hi > lo else 0
    return tuple(a + (b - a) * f for a, b in zip(CONFERENCE[lo], CONFERENCE[hi]))


def few(n):
    """Per bot, everybody shows the camera, up to five talk. A viewer never receives more than five cameras."""
    return talk(min(n, 6))


def total(*groups):
    return sum(n * r[0] for n, r in groups), sum(n * r[1] for n, r in groups) / 1024


CASES = [
    ("conference, few talk", total((100, few(100)))),
    ("conference, all talk", total((100, talk(100)))),
    ("lecture 1+500", total((1, PRESENTER), (500, VIEWER))),
    ("panel 5+500", total((5, few(6)), (500, (CAMERAS[5][0] + 4 * TALKER[0], CAMERAS[5][1] + 4 * TALKER[1])))),
    ("lecture with camera 1+200", total((1, (PRESENTER[0] + .06, PRESENTER[1] + 20)), (200, ((SCREEN[0][0] + SCREEN[2][0]) / 2, 333)))),
    ("10 groups of 25", total((250, few(25)))),
    ("audio only, few talk", total((100, (MICROPHONE[0] + 4 * TALKER[0], MICROPHONE[1] + 4 * TALKER[1])))),
    ("audio only, all talk", total((100, (MICROPHONE[0] + 98 * TALKER[0], MICROPHONE[1] + 98 * TALKER[1])))),
]

INK, SOFT, GRID, SURFACE = "#191919", "#666666", "#e4e4e4", "#ffffff"
COLORS = ["#257de0", "#f47230"]
W, H, L, T, PW, PH = 860, 330, 52, 74, 340, 200


def ticks(top):
    step = next(m * 10 ** e for e in range(-2, 5) for m in (1, 2, 2.5, 5) if top / (m * 10 ** e) <= 5)
    count = int(-(-top // step))
    return [round(i * step, 4) for i in range(count + 1)]


def panel(ox, title, unit, xlabel, series, index, lang):
    """series: (points, measured until x). A dot is a measured point."""
    fmt = lambda v: f"{v:g}".replace(".", "," if lang == "de" else ".")
    ys = ticks(max(p[index] for pts, _, _ in series for p in pts)); xmax = max(p[0] for pts, _, _ in series for p in pts)
    px = lambda x: ox + x / xmax * PW
    py = lambda y: T + PH - y / ys[-1] * PH
    out = [f'<text x="{ox}" y="{T - 16}" font-weight="600" fill="{INK}">{title} <tspan font-weight="400" fill="{SOFT}">({unit})</tspan></text>']
    for y in ys:
        out.append(f'<line x1="{ox}" x2="{ox + PW}" y1="{py(y):.1f}" y2="{py(y):.1f}" stroke="{GRID}"/><text x="{ox - 8}" y="{py(y) + 4:.1f}" text-anchor="end" fill="{SOFT}">{fmt(y)}</text>')
    for x in ticks(xmax):
        if x <= xmax:
            out.append(f'<text x="{px(x):.1f}" y="{T + PH + 18}" text-anchor="middle" fill="{SOFT}">{fmt(x)}</text>')
    out.append(f'<text x="{ox + PW / 2}" y="{T + PH + 38}" text-anchor="middle" fill="{SOFT}">{xlabel}</text>')
    for color, (pts, until, dots) in zip(COLORS, series):
        path = lambda ps: "M" + "L".join(f"{px(p[0]):.1f} {py(p[index]):.1f}" for p in ps)
        style = f'fill="none" stroke="{color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"'
        solid, dashed = [p for p in pts if p[0] <= until], [p for p in pts if p[0] >= until]
        if len(solid) > 1: out.append(f'<path d="{path(solid)}" {style}/>')
        if len(dashed) > 1: out.append(f'<path d="{path(dashed)}" {style} stroke-dasharray="6 5"/>')
        for p in dots:
            out.append(f'<circle cx="{px(p[0]):.1f}" cy="{py(p[index]):.1f}" r="4.5" fill="{color}" stroke="{SURFACE}" stroke-width="2"/>')
        end = pts[-1]
        out.append(f'<text x="{px(end[0]) + 7:.1f}" y="{py(end[index]) + 4:.1f}" fill="{INK}">{fmt(round(end[index], 2) if end[index] < 10 else round(end[index]))}</text>')
    return "".join(out)


def chart(name, lang, title, xlabel, legend, series, units, note):
    keys = "".join(f'<line x1="{L + i * 260}" x2="{L + 18 + i * 260}" y1="{H + 5}" y2="{H + 5}" stroke="{c}" stroke-width="2"/><text x="{L + 25 + i * 260}" y="{H + 9}" fill="{INK}">{t}</text>'
                   for i, (c, t) in enumerate(zip(COLORS, legend)))
    body = panel(L, "CPU", units[0], xlabel, series, 1, lang) + panel(L + PW + 78, "RAM", units[1], xlabel, series, 2, lang)
    (OUT / f"{lang}-{name}.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H + 48}" font-family="system-ui,sans-serif" font-size="12.5" role="img" aria-label="{title}">'
        f'<rect width="{W}" height="{H + 48}" fill="{SURFACE}"/><text x="{L - 40}" y="28" font-size="17" font-weight="600" fill="{INK}">{title}</text>{body}{keys}'
        f'<text x="{L}" y="{H + 33}" fill="{SOFT}">{note}</text></svg>\n')


def sums(per_bot, xs, extra=(0, 0)):
    return [(n, n * per_bot(n)[0] + extra[0], (n * per_bot(n)[1] + extra[1]) / 1024) for n in xs]


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    flat = lambda d: [(x, *v) for x, v in d.items()]
    conf_x = sorted({*CONFERENCE, *range(15, 101, 5)})
    lecture_x = [0, 7, *range(50, 501, 50)]
    lecture = sums(lambda n: VIEWER, lecture_x, PRESENTER)
    plan = [(x, c * CPU_PLAN, m * MEM_PLAN) for x, c, m in lecture]
    for lang, w in {
        "de": dict(bot="Bedarf eines Bots nach empfangenen Kameras", cams="Empfangene Kameras", b=["Zuhörer", "Zuhörer mit geteiltem Bildschirm"], bn="Punkte: gemessen, Mittel über 45 Sekunden",
                   conf="Konferenz: alle mit Mikrofon und Kamera", users="Nutzer in der Sitzung", c=["Wenige reden gleichzeitig", "Alle reden gleichzeitig"], cn="Alle Bots zusammen. Punkte: aus Messung, gestrichelt: hochgerechnet",
                   lec="Vortrag: 1 Bildschirm, Zuhörer ohne Kamera", aud="Zuhörer", l=["Verbrauch auf dem Messrechner", "Planwert mit Reserve"], ln="Alle Bots zusammen, hochgerechnet aus Messungen mit bis zu 7 Zuhörern"),
        "en": dict(bot="Need of one bot by received cameras", cams="Received cameras", b=["Listener", "Listener with a shared screen"], bn="Dots: measured, average over 45 seconds",
                   conf="Conference: everybody with microphone and camera", users="Users in the meeting", c=["Few talk at the same time", "Everybody talks at the same time"], cn="All bots together. Dots: from measurements, dashed: extrapolated",
                   lec="Lecture: 1 screen, listeners without camera", aud="Listeners", l=["Usage on the measuring machine", "Planning value with reserve"], ln="All bots together, extrapolated from measurements with up to 7 listeners"),
    }.items():
        chart("bot", lang, w["bot"], w["cams"], w["b"], [(flat(CAMERAS), 99, flat(CAMERAS)), (flat(SCREEN), 99, flat(SCREEN))], ("vCPU", "MiB"), w["bn"])
        chart("conference", lang, w["conf"], w["users"], w["c"],
              [(sums(few, conf_x), 6, sums(few, [2, 4, 6])), (sums(talk, conf_x), 11, sums(talk, CONFERENCE))], ("vCPU", "GiB"), w["cn"])
        chart("lecture", lang, w["lec"], w["aud"], w["l"], [(lecture, 7, []), (plan, 0, [])], ("vCPU", "GiB"), w["ln"])
    for name, (cpu, mem) in CASES:
        print(f"{name:28} {cpu:6.0f} vCPU {mem:5.0f} GiB   plan {cpu * CPU_PLAN:5.0f} vCPU {mem * MEM_PLAN:5.0f} GiB")
