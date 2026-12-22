# Wie viele Ressourcen brauchen die Bots?

**Deutsch** · [English](sizing.md)

Dieses Dokument beziffert CPU und RAM der **Bots**, also des Lasttest-Tools. Der Bedarf des BBB-Servers ist nicht enthalten.

## Kurzfassung

| Testfall | Verbrauch CPU | Verbrauch RAM | Planwert CPU | Planwert RAM |
|---|---|---|---|---|
| **100 Nutzer, alle mit Audio und Kamera, wenige reden gleichzeitig** | 34 vCPU | 34 GiB | **52 vCPU** | **42 GiB** |
| **100 Nutzer, alle mit Audio und Kamera, alle reden gleichzeitig** | 178 vCPU | 88 GiB | **267 vCPU** | **109 GiB** |
| **1 Person teilt den Bildschirm, 500 Zuhörer ohne Kamera** | 158 vCPU | 163 GiB | **237 vCPU** | **204 GiB** |
| Podium: 5 Personen mit Kamera und Ton, 500 Zuhörer | 107 vCPU | 159 GiB | 160 vCPU | 199 GiB |
| Vorlesung: 1 Person mit Kamera und Bildschirm, 200 Zuhörer | 69 vCPU | 66 GiB | 103 vCPU | 82 GiB |
| 10 Gruppen mit je 25 Nutzern, alle mit Kamera, wenige reden | 86 vCPU | 85 GiB | 129 vCPU | 106 GiB |
| 100 Nutzer nur mit Audio, wenige reden | 27 vCPU | 32 GiB | 40 vCPU | 41 GiB |
| 100 Nutzer nur mit Audio, alle reden | 153 vCPU | 80 GiB | 229 vCPU | 100 GiB |

- **Alle Zeilen sind Hochrechnungen.** Gemessen wurden Sitzungen mit bis zu 11 Nutzern, siehe [Grenzen](#grenzen).
- **Verbrauch** gilt für den schnellen Messrechner. Der **Planwert** rechnet 50 % CPU und 25 % RAM dazu, für langsamere
  Server-CPUs, TURN/TLS und Spitzen. Dieser Aufschlag ist eine Schätzung.
- **Kubernetes reserviert mehr als den Planwert**, weil jeder Bot ein festes Limit bekommt. Siehe
  [Was der Cluster reserviert](#was-der-cluster-reserviert).

## Kurven

### Ein einzelner Bot

![CPU und RAM eines Bots nach empfangenen Kameras](charts/de-bot.svg)

Der geteilte Bildschirm kostet deutlich mehr CPU als mehrere Kameras. Die Teilnehmerzahl allein ändert nichts: Von 3 bis
20 Nutzern ohne Video blieb ein Zuhörer bei 0,08 vCPU.

### 100 Nutzer mit Audio und Kamera

![CPU und RAM aller Bots einer Konferenz](charts/de-conference.svg)

Bei den Kameras gibt es eine Obergrenze: Zuschauer empfangen in BBB 4 höchstens 5 gleichzeitig, Moderatoren alle. Beim Ton
gibt es sie nicht. LiveKit schickt jede sprechende Person als eigenen Tonstrom an alle, deshalb steigt die Kurve
überproportional, wenn alle reden.

**Für realistische Konferenzen:** Den meisten Rollen `muted: true` geben und nur wenige Sprecher offen lassen. Bots mit
offenem Mikrofon reden alle zur gleichen Zeit.

### 500 Zuhörer mit geteiltem Bildschirm

![CPU und RAM aller Bots eines Vortrags](charts/de-lecture.svg)

Der Bedarf wächst gleichmäßig mit der Zahl der Zuhörer, je Zuhörer 0,31 vCPU und 333 MiB.

## Messwerte pro Bot

| Rolle | CPU im Mittel | CPU P95 | RAM im Mittel | CPU-Spitze beim Beitritt |
|---|---|---|---|---|
| Zuhörer, kein Video | 0,09 vCPU | 0,13 vCPU | 280 MiB | 0,65 vCPU |
| Zuhörer, 5 Kameras | 0,16 vCPU | 0,17 vCPU | 301 MiB | 0,65 vCPU |
| Zuhörer, geteilter Bildschirm | 0,31 vCPU | 0,35 vCPU | 333 MiB | 0,78 vCPU |
| Sprecher ohne Kamera | 0,21 vCPU | 0,27 vCPU | 312 MiB | 0,78 vCPU |
| Mikrofon und Kamera, empfängt 5 Kameras | 0,34 vCPU | 0,39 vCPU | 347 MiB | 0,81 vCPU |
| Presenter mit Mikrofon und Bildschirm | 0,69 vCPU | 0,77 vCPU | 499 MiB | 1,25 vCPU |
| Jede weitere gleichzeitig redende Person | +0,013 vCPU | | +5 MiB | |

**Beitrittswelle:** Treten 500 Nutzer im selben Moment bei, brauchen sie zusammen kurzzeitig rund 390 vCPU. Mit
`joinPerSecond: 1` überlappen sich nur wenige Beitritte, und die Spitze fällt nicht ins Gewicht.

## Was der Cluster reserviert

Die Bot-Größe ist Request und Limit zugleich. `bot.cpu` und `bot.memory` gelten für alle Rollen, `roles[].cpu` und
`roles[].memory` überschreiben sie für eine Rolle. Mit einer einzigen Größe für alle ergibt sich:

| Testfall | Empfehlung pro Bot | Reserviert | Mit der Voreinstellung (2 vCPU, 3 GiB) |
|---|---|---|---|
| 100 Nutzer mit Kamera, wenige reden | `cpu: 1500m`, `memory: 1Gi` | 150 vCPU, 100 GiB | 200 vCPU, 300 GiB |
| 100 Nutzer mit Kamera, alle reden | `cpu: "4"`, `memory: 2Gi` | 400 vCPU, 200 GiB | zu knapp |
| 1 Bildschirm, 500 Zuhörer | `cpu: 1500m`, `memory: 1Gi` | 752 vCPU, 501 GiB | 1002 vCPU, 1503 GiB |

Auf eine Node mit 32 vCPU passen bei 1500m rund 20 Bots. Für 501 Bots sind das 26 Nodes, bei der Voreinstellung 34.

### Eigene Größe je Rolle

Bei Vorträgen lohnen sich kleinere Pods für die Zuhörer:

| Testfall | Presenter oder Podium | Zuhörer | Reserviert | Statt |
|---|---|---|---|---|
| 1 Bildschirm, 500 Zuhörer | `cpu: "2"`, `memory: 1Gi` | `cpu: "1"`, `memory: 768Mi` | 502 vCPU, 376 GiB | 752 vCPU, 501 GiB |
| Podium mit 5 Kameras, 500 Zuhörer | `cpu: 1500m`, `memory: 1Gi` | `cpu: 750m`, `memory: 768Mi` | 383 vCPU, 380 GiB | 758 vCPU, 505 GiB |

```yaml
roles:
  - { name: presenter, count: 1, moderator: true, audio: microphone, screenshare: true, cpu: "2", memory: 1Gi }
  - { name: listener, fill: true, audio: listen, cpu: "1", memory: 768Mi }
```

Die Größen der Zuhörer sind aus den Messwerten pro Bot abgeleitet und **nicht mit diesen Limits getestet**. Bei zu viel
Drosselung wird die Stufe ungültig, deshalb vorher klein prüfen und die Zuhörer bei Bedarf vergrößern.

### Hinweise zur Größe

- **RAM:** 1 GiB statt 3 GiB reicht für beide üblichen Fälle.
- **CPU:** Ein Lauf mit 7 Kamera-Nutzern bestand auch mit `cpu: "1"` und `memory: 1Gi`, wurde dabei aber schon in 6 % der
  Zeitfenster gedrosselt (Grenze: 10 %). Auf langsameren CPUs ist das zu knapp.
- **Kontrolle:** Vor dem großen Lauf dasselbe Szenario mit 20 bis 30 Nutzern fahren. Liegt *Bot-CPU P95* unter 60 %, darf
  `bot.cpu` kleiner werden. Über 85 % wird die Stufe ungültig.

## So wurde gemessen

- **Aufbau:** BBB 4.0.8 mit LiveKit und Standardeinstellungen, Chromium aus Playwright 1.66.1, Ryzen 9 8945HS, VM mit
  12 vCPU. Der gemessene Bot lief allein in einem Container mit eigenem Zähler (cgroup). BBB und die übrigen Teilnehmer
  sind deshalb nicht enthalten, obwohl alles auf einem Rechner lief.
- **RAM** ist das Working Set, nach dem auch Kubernetes entscheidet.
- **Testmedien:** Kamera 640x360, beim Empfänger rund 7 Bilder pro Sekunde. Bildschirm rund 15 Bilder pro Sekunde.
- **Rohdaten und Skripte:** [dev/bot-resources/](../dev/bot-resources/). `measure.py` misst, `charts.py` enthält das
  Rechenmodell und zeichnet die Kurven.

### Grenzen

- **Hochrechnung:** Gemessen wurden Konferenzen bis 11 Nutzer, bis zu 10 gleichzeitig Redende und Vorträge bis 7 Zuhörer.
  Größere Werte setzen den Verlauf gerade fort.
- **Größte Unsicherheit:** *Alle reden gleichzeitig*. Bei 8 und 11 Nutzern war der Messrechner stärker ausgelastet, die
  Werte können zu hoch sein. Ob der Verlauf bis 100 so bleibt, ist nicht geprüft.
- **Medienweg:** Direkt über UDP. Mit Proxy und TURN/TLS kommt CPU für die Verschlüsselung hinzu.
- **BBB 3 und geänderte Einstellungen:** Nicht gemessen. Mehr Kameras pro Seite oder höhere Kameraqualität kosten mehr.
