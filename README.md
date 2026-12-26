# Tauchroboter ROV-1

Ein selbst gebauter Tauchroboter (ROV, «Remotely Operated Vehicle») zum Filmen im See. Ein Raspberry Pi im Roboter nimmt das Kamerabild auf. Vom Boot aus sieht man das Livebild auf dem iPad und bedient alles mit einem Gamecontroller oder per Touch.

Dieses Repo enthält alles, was auf dem Pi läuft: den Steuer-Server, die Bedienseite fürs iPad, die Einstellungen für den Video-Server und ein Skript, das einen frischen Pi in einem Rutsch einrichtet. Der Code ist ausführlich auf Deutsch kommentiert, damit man ihn auch ohne Programmiererfahrung nachvollziehen kann.

> **Stand Dezember 2026:** Livebild, Bedienseite, Aufnahme und Fotos laufen auf dem Tisch, über das ausgerollte 50-m-Kabel. Motoren, Gehäuse, Akku und Licht folgen; die Anleitung dazu kommt, sobald sie ausprobiert sind.

## So funktioniert es

```
      BOOT                                   50 m Netzwerkkabel              ROV
┌──────────────────┐        ┌───────────────┐  (nur Daten)  ┌──────────────────────────────┐
│ iPad (Safari)    │  WLAN  │ Reiserouter   │═══════════════│ Raspberry Pi 4               │
│ + Gamecontroller │ ~~~~~~ │ GL.iNet Mango │               │  ├─ MediaMTX   (Video)       │
│   (Bluetooth)    │        │ 192.168.8.1   │               │  ├─ server.py  (Steuerung)   │
└──────────────────┘        └───────────────┘               │  └─ Kamera (Camera Module 3) │
                                                            └──────────────────────────────┘
```

Auf dem Pi laufen zwei Programme, beide starten beim Einschalten von selbst:

| Programm | Aufgabe | Adresse |
|---|---|---|
| **MediaMTX** (fertiges Programm) | holt das Bild von der Kamera, lässt es vom Video-Chip komprimieren und schickt es per WebRTC ans iPad, mit rund 0,2 s Verzögerung. Nimmt auf Wunsch auf die SD-Karte auf. | Port 8889 |
| **server.py** (eigenes Python-Programm) | liefert die Bedienseite aus, nimmt die Befehle vom iPad entgegen (Fokus, Auflösung, Aufnahme, Fotos). Schickt jede Sekunde Messwerte zurück (Temperatur, Speicherplatz, Stromversorgung). | Port 8080 |

Auf dem iPad öffnet man in Safari `http://rov.local:8080`. Die Seite holt das Video direkt bei MediaMTX und hält eine Dauerverbindung (WebSocket) zu `server.py`.

## Was die Bedienseite kann

- Livebild im Vollbild, auf Wunsch um 180° gedreht und digital stabilisiert
- Bedienung mit PS4-/PS5-/Xbox-Controller oder per Touch
- Anzeigen (HUD): Verbindung, Verzögerung, Pi-Temperatur, Speicherplatz, Aufnahmezeit; Platzhalter für Tiefe, Wassertemperatur, Akku und Kompass
- Fokus in festen Stufen (50 cm, 1 m, 2 m, unendlich, Auto)
- Fokus per Tipp: Antippen einer Stelle im Livebild stellt genau dort scharf
- Videoauflösung 720p30, 720p60 oder 1080p30
- Aufnahme auf die SD-Karte des Pi (beste Qualität) oder direkt aufs iPad (so wie auf dem Bildschirm, also gedreht und stabilisiert)
- Fotos in voller Auflösung (4608 × 2592)
- Galerie der Fotos und Videos auf dem Pi, mit «In Fotos sichern» und Löschen
- Knöpfe zum sauberen Ausschalten und Neustarten des Pi

Sticks (Controller und Touch): links vor/zurück = Schub (links/rechts ohne Wirkung), rechts links/rechts = Drehen, rechts vor/zurück = Auf/Ab. Kleine Ausschläge zählen nicht (Totzone 12 %). Am rechten Stick wird die kleinere Richtung unterdrückt, solange sie unter 30 % der grösseren liegt, bis 50 % weich eingeblendet (gleiche Werte wie im Simulator); schräg gedrückt geht Drehen und Tauchen zugleich. Die frühere Belegung (links fahren und drehen, rechts auf/ab) ist noch eingebaut: `STICK.layout = 'klassisch'` am Anfang von `app.js`.
Belegung des Controllers: siehe Kopf von [`pi/rov/static/app.js`](pi/rov/static/app.js).

## Hardware

Für den aktuellen Stand (Tischtest):

| Teil | Wofür |
|---|---|
| Raspberry Pi 4 Modell B, 1 GB | Hirn des ROV. Bewusst kein Pi 5: Nur der Pi 4 hat einen Hardware-Encoder für H.264-Video. |
| Raspberry Pi Camera Module 3 Wide (120°) | Kamera mit Autofokus |
| microSD-Karte 64 GB | Betriebssystem, Aufnahmen, Fotos |
| Netzteil USB-C für den Pi | Strom auf dem Tisch |
| Netzwerkkabel Cat6, 50 m, PE-Aussenmantel | Verbindung Boot ↔ ROV (gleichzeitig Halteleine) |
| GL.iNet GL-MT300N-V2 «Mango» | Reiserouter: macht aus dem Kabel ein WLAN fürs iPad |
| iPad + Gamecontroller (Bluetooth) | Bedienung |

Später dazu: Antriebe mit Motorreglern und PWM-Board, 4S-LiPo-Akku mit Spannungswandler und Sicherung, zwei dimmbare LED-Lampen, wasserdichtes Gehäuse.

## Netzwerk

- Der Reiserouter (GL.iNet, Werkseinstellung `192.168.8.1`) spannt ein WLAN auf. Das iPad verbindet sich damit.
- Der Pi hängt per Kabel am LAN-Anschluss des Routers und bekommt seine Adresse per DHCP. Im Router ist eine feste Zuteilung eingerichtet: **`192.168.8.10`**.
- Der Pi heisst `rov` und ist darum auch als **`rov.local`** erreichbar (mDNS/Bonjour, macht der Dienst avahi auf dem Pi).
- Auf dem See gibt es kein Internet, und es braucht auch keines. Darum sind in MediaMTX die STUN-Server abgeschaltet: WebRTC würde sonst erst vergeblich das Internet suchen.

| Port | Dienst | Von wo erreichbar |
|---|---|---|
| 8080 | Bedienseite und Steuerung (`server.py`) | WLAN |
| 8889 | Video per WebRTC (MediaMTX) | WLAN |
| 8554 | Video per RTSP (MediaMTX), z.B. zum Testen mit VLC | WLAN |
| 9997 | Steuerschnittstelle von MediaMTX | nur der Pi selbst |
| 22 | SSH | WLAN |

Falls `rov.local` mal nicht gefunden wird: `http://192.168.8.10:8080` nehmen.

## Inhalt des Repos

```
pi/
  rov/                    → kommt auf dem Pi nach ~/rov
    server.py               Steuer-Server: Webseite, Fokus, Aufnahme, Fotos, Galerie
    mixer.py                Mischer: Sticks -> Thruster (Aufbau Tisch mit 1, ROV mit 4 Thrustern)
    motoren.py              Motorausgang mit Wächter: stoppt, wenn Befehle ausbleiben oder etwas hängt
    motoren_stopp.py        Not-Stopp, läuft nach jedem Ende oder Absturz des Servers
    pca9685.py              Treiber für das PWM-Board der Motoren
    leck.py                 Lecksensor: misst an zwei blanken Drähten, ob Wasser im Rohr ist
    leckwaechter.py         beurteilt die Messwerte: trocken, feucht (Warnung) oder nass (Alarm)
    requirements.txt        Python-Bibliotheken (aiohttp, smbus2)
    static/                 Bedienseite fürs iPad
      index.html              Aufbau der Seite
      hud.css                 Aussehen
      app.js                  Hauptprogramm: Controller, Anzeigen, Einstellungen
      motorsound.js           Motorgeräusch (aus dem 3D-Simulator übernommen, unverändert)
      sim/                    Simulation statt Kamerabild für Tests am Tisch: 3D-See aus dem
                              Simulator, gesteuert mit den Sticks (three.js liegt bei, MIT-Lizenz)
      ersatz.mp4              Filmschleife als Reserve, falls das Gerät kein 3D kann
      video.js                Livebild per WebRTC (WHEP)
      stabilizer.js           digitale Bildstabilisierung
      recorder.js             Aufnahme direkt aufs iPad
      gallery.js              Galerie der iPad-Aufnahmen
      files.js                Galerie der Dateien auf dem Pi
      sounds/                 Hintergrundmusik (mit Gemini erstellt) und Töne für Auslöser
                              und Aufnahme (selbst erzeugt mit tools/make_sounds.py)
    tools/make_sounds.py    erzeugt die Töne rein rechnerisch, ohne fremde Tondateien
    tools/pwm_measure.py    misst das Motorsignal nach (Takt des PWM-Boards einmessen)
    tools/langsam_test.py   Tischtest: wie langsam läuft ein Thruster zuverlässig (Protokoll in ~/rov-tests/)
      manifest.webmanifest, icon.png   damit die Seite als App auf den Homescreen kann
  mediamtx/mediamtx.yml   → /usr/local/etc/mediamtx.yml
  systemd/*.service       → /etc/systemd/system/ (Autostart der beiden Dienste)
  sudoers/                → /etc/sudoers.d/ (Ausschalten und Neustarten ohne Passwort)
setup/install.sh          richtet einen frischen Pi ein
tools/pull-from-pi.sh     holt den aktuellen Stand vom Pi ins Repo
```

## Nachbauen

### 1. Pi vorbereiten

1. Mit dem [Raspberry Pi Imager](https://www.raspberrypi.com/software/) **Raspberry Pi OS Lite (64-bit)** auf die microSD-Karte schreiben. In den Einstellungen des Imagers gleich festlegen: Hostname `rov`, Benutzername und Passwort, SSH einschalten.
2. Kamera mit dem Flachbandkabel anschliessen (nur bei ausgeschaltetem Pi).
3. Reiserouter einschalten. Das WLAN und sein Passwort stehen auf dem Kleber am Router. Pi per Netzwerkkabel an den LAN-Anschluss des Routers hängen und einschalten. Den Mac und später das iPad mit diesem WLAN verbinden.
4. Im Router (Weboberfläche unter `http://192.168.8.1`) dem Pi die feste Adresse `192.168.8.10` zuteilen. Das ist optional, aber praktisch.

### 2. Repo auf den Pi kopieren und Setup starten

Vom Mac aus, im Ordner, in dem das Repo liegt. `BENUTZER` durch den Benutzernamen ersetzen, der im Imager festgelegt wurde:

```bash
scp -r tauchroboter-rov BENUTZER@rov.local:
```

```bash
ssh BENUTZER@rov.local
```

Auf dem Pi:

```bash
cd ~/tauchroboter-rov && ./setup/install.sh
```

Das Skript installiert die nötigen Pakete, richtet den Steuer-Server und MediaMTX ein und sorgt dafür, dass beides beim Booten startet. Jeder Schritt ist im Skript erklärt. Danach einmal neu starten:

```bash
sudo reboot
```

### 3. Testen

1. Kamera prüfen: `rpicam-hello --list-cameras` muss die Kamera auflisten.
2. iPad mit dem WLAN des Routers verbinden, in Safari `http://rov.local:8080` öffnen. Livebild sollte erscheinen.
3. Gamecontroller in den Bluetooth-Einstellungen des iPad koppeln. Safari meldet ihn der Seite erst, wenn man auf der Seite einmal eine Taste drückt.
4. Tipp: In Safari über Teilen → «Zum Home-Bildschirm» wird die Seite zu einer App im Vollbild.

## Nützliche Befehle auf dem Pi

```bash
journalctl -u rov -f                    # Ausgaben des Steuer-Servers live
journalctl -u mediamtx -f               # Ausgaben des Video-Servers live
sudo systemctl restart rov              # Steuer-Server neu starten
sudo systemctl restart mediamtx         # Video-Server neu starten
vcgencmd measure_temp                   # Temperatur des Pi
```

Fotos liegen in `~/photos`, Videos in `~/recordings`.

## Notfälle testen

`tests/notfaelle/` spielt Notfälle durch, ohne Pi und ohne Motor: Verbindung weg, Absturz, Wackelkontakt am PWM-Board, zwei Geräte, Simulation, Leck. Ein nachgebildetes PWM-Board zeichnet auf, was die Motoren tun würden.

```bash
python3 -m venv venv && venv/bin/pip install -r pi/rov/requirements.txt
venv/bin/python tests/notfaelle/notfaelle.py       # Server, rund 90 Sekunden
```

`bedienseite.py` im selben Ordner prüft zusätzlich die Bedienseite in einem Browser (braucht `playwright`).

## Nicht im Repo

- **Laufzeitdaten** wie `settings.json` (zuletzt gewählte Videoauflösung), Fotos und Aufnahmen.
