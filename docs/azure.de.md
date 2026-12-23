# Lasttest in Azure auf Knopfdruck

**Deutsch** · [English](azure.md)

Ein GitHub-Workflow legt einen Cluster in Azure an, führt ein Szenario aus, sichert den Bericht und löscht alles wieder.

> **Stand:** Terraform, Workflows und Skripte sind statisch geprüft, die Testablauf-Steuerung mit simulierten Bots. Ein Lauf in
> Azure steht noch aus. Deshalb zuerst mit `small-check.yaml` beginnen.

## Ablauf

1. **Images bauen** und in die GitHub Container Registry legen, einmal pro Commit.
2. **Planen:** Zugang zu BBB und Szenario prüfen, Zahl der Nodes berechnen und mit dem vCPU-Kontingent vergleichen. Bis hier kostet Azure nichts.
3. **Aufbauen:** Terraform legt eine Ressourcengruppe mit einem AKS-Cluster an.
4. **Testen:** Selbsttest mit 2 Bots, dann das Szenario. Der Controller bekommt keine öffentliche Adresse.
5. **Bericht sichern** als Artefakt des Workflows (HTML, CSV, JSON), 90 Tage lang.
6. **Löschen** der ganzen Ressourcengruppe, auch nach Fehler, Abbruch oder Zeitüberschreitung.

## Einmalig einrichten

Am besten ein eigenes Azure-Abonnement benutzen: Die Pipeline darf darin Ressourcen anlegen und löschen (*Contributor*).

1. Das Repo in ein eigenes GitHub-Konto kopieren, falls es jemand anderem gehört, und dort *Actions* einschalten.
   In einem Fork auch den Workflow *Azure cleanup* einzeln einschalten, sonst startet kein Test.
2. In der Azure Cloud Shell das richtige Abonnement wählen, [bootstrap.sh](../deploy/azure/bootstrap.sh) hochladen und ausführen. Nötig sind
   Rechte zum Anlegen von App-Registrierungen und Rollenzuweisungen.

   ```sh
   az account set --subscription NAME
   gh auth login
   bash bootstrap.sh OWNER/REPO
   ```

   Das Skript fragt nach Adresse und Secret des BBB-Servers und trägt alle Werte in GitHub ein.
3. Nur ohne `gh auth login`: Die ausgegebenen Werte selbst eintragen: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` und `AZURE_SUBSCRIPTION_ID` als *Variables*,
   `BBB_API_URL` und `BBB_SECRET` als *Secrets*. Optional setzt die Variable `BBB_CHECKSUM` ein anderes Verfahren als `sha256`.
4. Das vCPU-Kontingent der Region erhöhen lassen, siehe unten.
5. In Azure ein Budget mit Warnung anlegen. Es stoppt nichts, meldet aber unerwartete Kosten.

Wer Schreibrechte im Repo hat, kann Tests auf Kosten dieses Abonnements starten.

Es gibt kein gespeichertes Azure-Passwort. Die Anmeldung gilt nur für Workflows auf dem Branch `main` dieses Repos.

## Test starten

*Actions → Azure load test → Run workflow*, oder auf der Kommandozeile:

```sh
gh workflow run azure-load-test.yml -f scenario=small-check.yaml
```

| Eingabe | Bedeutung |
|---|---|
| `scenario` | Datei aus [scenarios/](../scenarios/). Eigene Szenarien dort ablegen, ihr `target` wird ersetzt |
| `vm_size` | VM-Größe der Bot-Nodes, `auto` wählt die sparsamste |
| `location` | Azure-Region, Standard `germanywestcentral` |
| `max_minutes` | Danach wird der Test beendet, höchstens 300 |
| `self_test` | Vorher mit 2 Bots prüfen |
| `language` | Sprache des Berichts |

| Szenario | Bots | Nodes | Kontingent (vCPU) | Testdauer | Kosten ca. |
|---|---|---|---|---|---|
| `classes-20x25-cameras.yaml` | 500 | 27 × 32 vCPU | 868 | 17 min | 46 € |
| `conference-100-cameras-screen.yaml` | 100 | 6 × 32 vCPU | 196 | 25 min | 12 € |
| `conference-100-cameras.yaml` | 100 | 6 × 32 vCPU | 196 | 25 min | 12 € |
| `conference-200-cameras-screen.yaml` | 200 | 14 × 32 vCPU | 452 | 26 min | 27 € |
| `conference-200-cameras.yaml` | 200 | 12 × 32 vCPU | 388 | 26 min | 24 € |
| `endurance-50-users-2h.yaml` | 50 | 2 × 32 vCPU | 68 | 123 min | 11 € |
| `join-storm-200.yaml` | 200 | 11 × 32 vCPU | 356 | 5 min | 15 € |
| `lecture-0500-listeners.yaml` | 501 | 18 × 32 vCPU | 580 | 27 min | 37 € |
| `lecture-0750-listeners.yaml` | 751 | 26 × 32 vCPU | 836 | 20 min | 48 € |
| `lecture-1000-listeners.yaml` | 1001 | 35 × 32 vCPU | 1124 | 27 min | 73 € |
| `lecture-1250-listeners.yaml` | 1251 | 44 × 32 vCPU | 1412 | 33 min | 100 € |
| `lecture-1500-listeners.yaml` | 1501 | 52 × 32 vCPU | 1668 | 40 min | 130 € |
| `lecture-1750-listeners.yaml` | 1751 | 61 × 32 vCPU | 1956 | 47 min | 167 € |
| `lecture-2000-listeners.yaml` | 2001 | 69 × 32 vCPU | 2212 | 53 min | 202 € |
| `meetings-seminars-20.yaml` | 500 | 27 × 32 vCPU | 868 | 27 min | 54 € |
| `meetings-teams-10.yaml` | 300 | 15 × 32 vCPU | 484 | 30 min | 32 € |
| `multiple-meetings-fixed.yaml` | 300 | 9 × 32 vCPU | 292 | 24 min | 18 € |
| `panel-5-cameras-500-listeners.yaml` | 505 | 13 × 32 vCPU | 420 | 27 min | 28 € |
| `screenshare-all-cameras.yaml` | 50 | 4 × 32 vCPU | 132 | 47 min | 11 € |
| `screenshare-one-camera.yaml` | 100 | 4 × 32 vCPU | 132 | 47 min | 11 € |
| `small-check.yaml` | 5 | 1 × 8 vCPU | 12 | 3 min | 0,70 € |

**Kosten:** Schätzung ohne Steuern, mit Listenpreisen für `germanywestcentral` vom Dezember 2026. Sie enthält 45 Minuten für Aufbau,
Bot-Start, Selbsttest und Löschen sowie 1,5 Mbit/s Empfang pro Bot, beides Annahmen. Endet ein Test früh an einer Grenze, wird er
billiger. Der Workflow nennt vor jedem Lauf die Schätzung mit aktuellen Preisen. `node deploy/azure/nodes.mjs` erzeugt diese Tabelle
neu, nach `npm ci` und `npm run build`.

**Große Vorträge:** Bei 1,5 Mbit/s pro Zuhörer muss der BBB-Server für 2000 Zuhörer rund 3 Gbit/s senden. Eine Anbindung mit 1 Gbit/s
wäre schon bei rund 650 Zuhörern voll. Dann misst der Test die Leitung.

**Große Konferenzen:** Der Moderator empfängt alle Kameras. Die Größe seines Bots ist hochgerechnet, gemessen wurden höchstens 10
empfangene Kameras. Wird die Stufe wegen Bot-Last ungültig, in der Rolle `host` mehr `cpu` eintragen.

**Ergebnis:** Der Workflow ist grün, wenn der Test ein Ergebnis geliefert hat, auch wenn eine Grenze gefunden wurde. Rot heißt: kein
gültiges Ergebnis oder ein Fehler beim Aufbau oder Löschen.

## Szenarien bearbeiten

Jedes Szenario ist eine kurze Textdatei in [scenarios/](../scenarios/). Datei auf GitHub öffnen und bearbeiten oder kopieren, Änderung auf `main`
speichern, beim Start den Dateinamen angeben. Nodes und Kosten berechnet der Workflow neu. Alle Felder erklärt die
[README](../README.de.md#szenarien). Im eigenen Cluster lassen sie sich auch in der Oberfläche ändern. Dort muss für mehr als 2500 Bots
`config.maxBotsPerRun` erhöht werden.

## Darauf achten

- **Erlaubnis:** Der Betreiber des BBB-Servers muss dem Lasttest zustimmen.
- **Netz:** Der BBB-Server muss aus dem Internet erreichbar sein. Alle Bots kommen von **einer** IP-Adresse, die der Workflow vor dem
  Test ausgibt und die sich bei jedem Lauf ändert. Rate-Limits und Firewalls können darauf anschlagen.
- **Kontingent:** Neue Abonnements haben meist zu wenig vCPU. Nötig sind beide Werte: die VM-Familie (*FSv2* oder *DASv5*) und die
  Gesamtzahl der Region.
- **Kosten:** Sie entstehen vom Aufbau bis zum Löschen, vor allem durch die Bot-Nodes. In privaten Repos verbraucht der Workflow außerdem GitHub-Actions-Minuten.
- **Abbrechen:** Wird der Workflow abgebrochen, löscht er den Cluster und versucht vorher, die
  bisherigen Messwerte zu sichern.
- **Sicherheitsnetz:** *Azure cleanup* läuft nach jedem Test und zusätzlich alle 6 Stunden. Es löscht Testgruppen, deren Workflow
  beendet oder deren Zeit abgelaufen ist. Ist der Löschschritt rot, im Azure-Portal nachsehen: Alle Gruppen heißen `bbb-stress-…`, dazu gehört je eine
  von Azure angelegte Gruppe `MC_bbb-stress-…`.
- **Bericht aufheben:** GitHub löscht das Artefakt nach 90 Tagen. Wichtige Berichte vorher herunterladen.

## Falls die Anmeldung scheitert

Meldet `azure/login`, dass keine passende *federated identity* existiert, steht das erwartete `subject` in der Meldung. Es muss genau
dem Eintrag der App-Registrierung `bbb-stress-github` entsprechen, sonst dort anpassen. Bei Repositories, die nach dem 15. Juli 2026
angelegt oder umbenannt wurden, enthält es zusätzlich Nummern (`repo:NAME@ID/REPO@ID:…`). `bootstrap.sh` trägt diese Form nur ein, wenn
du vorher mit `gh auth login` angemeldet bist.
