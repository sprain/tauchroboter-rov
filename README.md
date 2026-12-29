# Tauchroboter ROV-1

Ein selbst gebauter Tauchroboter (ROV, «Remotely Operated Vehicle») zum Filmen im See. Ein Raspberry Pi im Roboter nimmt das Kamerabild auf. Vom Boot aus sieht man das Livebild auf dem iPad und bedient alles mit einem Gamecontroller oder per Touch.

Dieses Repo enthält alles, was auf dem Pi läuft: den Steuer-Server, die Bedienseite fürs iPad, die Einstellungen für den Video-Server und ein Skript, das einen frischen Pi in einem Rutsch einrichtet. Der Code ist ausführlich auf Deutsch kommentiert, damit man ihn auch ohne Programmiererfahrung nachvollziehen kann.

> **Stand 27. Dezember 2026**
>
> - **Läuft auf dem Tisch:** Livebild, Bedienseite, Aufnahme und Fotos über das 50-m-Kabel. Ein Thruster (Unterwasser-Motor) lässt sich im Wassertopf steuern. Ein selbst gebauter Lecksensor erkennt Wasser.
> - **Programmiert, aber noch nicht am echten ROV ausprobiert:** die Steuerung mit vier Thrustern und «Tiefe halten».
> - **Fehlt noch:** Das Gehäuse ist im Bau. Das leere Rohr blieb in der Badewanne 25 Stunden lang trocken, im See war es noch nicht. Sensoren für Tiefe, Wassertemperatur und Akku gibt es noch keine.

## So funktioniert es

```
      BOOT                                   50 m Netzwerkkabel              ROV
┌──────────────────┐        ┌───────────────┐  (nur Daten)  ┌──────────────────────────────┐
│ iPad (Safari)    │  WLAN  │ Reiserouter   │═══════════════│ Raspberry Pi 4               │
│ + Gamecontroller │ ~~~~~~ │ GL.iNet Mango │               │  ├─ MediaMTX   (Video)       │
│   (Bluetooth)    │        │ 192.168.8.1   │               │  ├─ server.py  (Steuerung)   │
└──────────────────┘        └───────────────┘               │  ├─ Kamera (Camera Module 3) │
                                                            │  ├─ PWM-Board ── Thruster    │
                                                            │  └─ Lecksensor               │
                                                            └──────────────────────────────┘
```

Auf dem Pi laufen zwei Programme, beide starten beim Einschalten von selbst:

| Programm | Aufgabe | Adresse |
|---|---|---|
| **MediaMTX** (fertiges Programm) | holt das Bild von der Kamera, lässt es vom Video-Chip komprimieren und schickt es per WebRTC ans iPad, mit rund 0,2 s Verzögerung. Nimmt auf Wunsch auf die SD-Karte auf. | Port 8889 |
| **server.py** (eigenes Python-Programm) | liefert die Bedienseite aus, nimmt die Befehle vom iPad entgegen (Fahren, Fokus, Auflösung, Aufnahme, Fotos) und steuert die Motoren. Schickt jede Sekunde Messwerte zurück (Temperatur, Speicherplatz, Stromversorgung, Lecksensor). | Port 8080 |

Auf dem iPad öffnet man in Safari `http://rov.local:8080`. Die Seite holt das Video direkt bei MediaMTX und hält eine Dauerverbindung (WebSocket) zu `server.py`.

## Was die Bedienseite kann

- Livebild im Vollbild, auf Wunsch um 180° gedreht und digital stabilisiert
- Bedienung mit PS4-/PS5-/Xbox-Controller oder per Touch
- Anzeigen (HUD): Verbindung, Verzögerung, Pi-Temperatur, Speicherplatz, Aufnahmezeit, Lecksensor; Platzhalter für Tiefe und Wassertemperatur
- Fokus in festen Stufen (50 cm, 1 m, 2 m, unendlich, Auto)
- Fokus per Tipp: Antippen einer Stelle im Livebild stellt genau dort scharf
- Videoauflösung 720p30, 720p60 oder 1080p30
- Aufnahme auf die SD-Karte des Pi (beste Qualität) oder direkt aufs iPad (so wie auf dem Bildschirm, also gedreht und stabilisiert)
- Fotos in voller Auflösung (4608 × 2592) oder schnell in Videoauflösung
- Galerie der Fotos und Videos auf dem Pi, mit «In Fotos sichern» und Löschen
- Knöpfe zum sauberen Ausschalten und Neustarten des Pi
- Warnung bei Feuchtigkeit und Alarm bei Wasser im Rohr
- Motorgeräusch, an dem man Richtung und Leistung hört
- Simulation für Tests am Tisch: Statt des Kamerabilds erscheint ein 3D-See, durch den man mit den Sticks fährt. Die echten Motoren bleiben dabei auf Stopp.

## Fahren

| Eingabe | Wirkung |
|---|---|
| Linker Stick vor/zurück | vorwärts/rückwärts |
| Rechter Stick links/rechts | drehen |
| Rechter Stick vor/zurück | auftauchen/abtauchen |
| △ eine Sekunde halten | Antrieb freigeben |
| △ kurz drücken | Antrieb sofort sperren |

Die übrigen Tasten stehen am Anfang von [`app.js`](pi/rov/static/app.js). Dort lassen sich unter `STICK` auch die Totzone und die frühere Stick-Belegung (`layout: 'klassisch'`) einstellen. Kleine Ausschläge zählen nicht. Am rechten Stick wird eine leichte Nebenrichtung unterdrückt, damit das ROV beim Drehen nicht aus Versehen taucht.

In den Einstellungen (Zahnrad) gibt es dazu:

- **Aufbau** (Reiter Antrieb): «Tisch» steuert einen einzelnen Thruster an Kanal 0. «ROV» steuert alle vier: zwei fürs Fahren und Drehen (H1, H2), zwei fürs Auf- und Abtauchen (V1, V2).
- **Drosselung** (Reiter Antrieb): Obergrenze für die Motoren. Tisch 40 %, See 70 %, Voll 100 %.
- **Leistung** (Reiter Steuerung): 25 bis 100 % dieser Obergrenze.
- **Richtung** (Reiter Antrieb): kehrt einzelne Thruster um, falls sie falsch herum drehen.
- **Tiefe halten** (Reiter Antrieb, nur im Aufbau «ROV»): Das ROV steigt von selbst leicht auf. Ist der Stick für auf/ab losgelassen, drücken die senkrechten Thruster mit fester Kraft dagegen. Einen Tiefensensor braucht das nicht, die Tiefe wird also auch nicht gemessen.

Aufbau, Drosselung und Richtung lassen sich nur bei gesperrtem Antrieb ändern. Nach jedem Neustart gelten für Aufbau und Drosselung wieder die «Tisch»-Werte.

## Sicherheit

Das PWM-Board wiederholt den letzten Motorbefehl, bis ein neuer kommt. Darum stoppt die Software die Motoren von sich aus:

| Was passiert | Was die Motoren tun |
|---|---|
| Verbindung weg, Seite zu, iPad verstummt | Stopp nach rund einer halben Sekunde |
| `server.py` stürzt ab | sofort Stopp durch `motoren_stopp.py`, dann startet der Server neu |
| `server.py` friert ein | Stopp nach rund 3 Sekunden: Der Pi beendet das Programm und startet es neu |
| PWM-Board antwortet nicht | Der Server versucht laufend, es zurückzuholen und auf Stopp zu setzen. Danach muss man neu freigeben. |
| Zwei Geräte wollen fahren | Es fährt immer nur eines |
| Simulation eingeschaltet | Motoren bleiben auf Stopp, auf allen Geräten |

Geprüft ist das mit einem nachgebildeten PWM-Board (siehe [Notfälle testen](#notfälle-testen)), noch nicht mit laufendem Thruster.

**Grenzen:** Friert der ganze Pi ein, kann keine Software mehr stoppen. Am Tisch gehört der Akkustecker darum in Griffweite. Die Bedienseite hat kein Passwort: Wer im WLAN ist, kann das ROV steuern.

## Hardware

Für Bild und Bedienung:

| Teil | Wofür |
|---|---|
| Raspberry Pi 4 Modell B, 1 GB | Hirn des ROV. Bewusst kein Pi 5: Nur der Pi 4 hat einen Hardware-Encoder für H.264-Video. |
| Raspberry Pi Camera Module 3 Wide (120°) | Kamera mit Autofokus |
| microSD-Karte 64 GB | Betriebssystem, Aufnahmen, Fotos |
| Netzteil USB-C für den Pi | Strom auf dem Tisch |
| Netzwerkkabel Cat6, 50 m, PE-Aussenmantel | Verbindung Boot ↔ ROV (gleichzeitig Halteleine) |
| GL.iNet GL-MT300N-V2 «Mango» | Reiserouter: macht aus dem Kabel ein WLAN fürs iPad |
| iPad + Gamecontroller (Bluetooth) | Bedienung |

Für den Motortest am Tisch:

| Teil | Wofür |
|---|---|
| APISQUEEN U2 Mini mit Regler | Thruster. Der Motorregler sitzt im Kabel. |
| PWM-Board PCA9685 | erzeugt das Steuersignal für bis zu 16 Motorregler |
| LiPo-Akku 4S, 5000 mAh | Strom für den Thruster |
| Adapter XT90 → XT60 | verbindet Akku und Thruster |
| LiPo-Ladegerät und Brandschutztasche | sicher laden und lagern |
| Jumperkabel Buchse–Buchse | Pi ↔ PWM-Board, dazu zwei Stück je Lecksensor |

Fürs fertige ROV kommen dazu: drei weitere Thruster, Stromverteiler, Sicherung, Spannungswandler für den Pi und das wasserdichte Gehäuse. Lampen sind vorerst keine geplant.

## Verkabelung

Nur bei ausgeschaltetem Pi und abgezogenem Akku stecken. «Pin» meint die Nummer auf der Stiftleiste des Pi, nicht die GPIO-Nummer.

**PWM-Board**

| PWM-Board | Pi |
|---|---|
| VCC | Pin 1 (3,3 V) |
| SDA | Pin 3 |
| SCL | Pin 5 |
| GND | Pin 6 |

**Thruster:** Der kleine Stecker kommt auf Kanal 0 des PWM-Boards, weiss auf PWM und schwarz auf GND. Der dicke Stecker (XT60) kommt über den Adapter an den Akku. Im Aufbau «ROV» gilt: Kanal 0 = H1, 1 = H2, 2 = V1, 3 = V2.

**Lecksensor:** Ein Fühler besteht aus zwei Jumperkabeln. Je ein Ende abschneiden, 1 cm blank machen und die blanken Enden mit 2 mm Abstand nebeneinander befestigen. Löten muss man nichts.

| Fühler | Pins am Pi |
|---|---|
| vorne | 13 und 14 |
| hinten (darf fehlen) | 18 und 20 |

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
      manifest.webmanifest, icon.png   damit die Seite als App auf den Homescreen kann
    tools/make_sounds.py    erzeugt die Töne rein rechnerisch, ohne fremde Tondateien
    tools/pwm_measure.py    misst das Motorsignal nach (Takt des PWM-Boards einmessen)
    tools/langsam_test.py   Tischtest: wie langsam läuft ein Thruster zuverlässig (Protokoll in ~/rov-tests/)
  mediamtx/mediamtx.yml   → /usr/local/etc/mediamtx.yml
  systemd/*.service       → /etc/systemd/system/ (Autostart der beiden Dienste)
  sudoers/                → /etc/sudoers.d/ (Ausschalten und Neustarten ohne Passwort)
setup/install.sh          richtet einen frischen Pi ein
tests/notfaelle/          spielt Notfälle ohne Pi und ohne Motor durch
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

### 4. Ersten Thruster anschliessen

Der Thruster muss beim Laufen ganz unter Wasser sein, zum Beispiel in einem grossen Topf. An der Luft überhitzt er.

1. **Takt des PWM-Boards messen, bevor der Akku dran ist.** Der Taktgeber weicht je nach Exemplar ab. Beim ersten Versuch lief der Thruster deswegen beim Anschliessen von selbst los. Die Anleitung steht am Anfang von [`pwm_measure.py`](pi/rov/tools/pwm_measure.py), der gemessene Wert kommt als `OSC_HZ` in [`pca9685.py`](pi/rov/pca9685.py).
2. Bedienseite öffnen und prüfen: Antrieb gesperrt, Aufbau «Tisch», Drosselung «Tisch», Leistung 25 %.
3. Thruster ins Wasser legen und erst jetzt den Akku anschliessen. Der Motor muss stillstehen, sonst sofort wieder abziehen.
4. △ eine Sekunde halten und den linken Stick vorsichtig bewegen.

Wie langsam der Thruster zuverlässig dreht, misst [`langsam_test.py`](pi/rov/tools/langsam_test.py). Im Test waren es 40 µs über und 30 µs unter dem Stopp-Signal von 1500 µs. «Tiefe halten» richtet sich danach.

### 5. Lecksensor einmessen

1. Fühler trocken in die Luft halten und unter Einstellungen > Allgemein > Lecksensor auf «Einmessen» tippen. Das dauert 5 Sekunden. Ohne Einmessen gibt es keine Warnung bei Feuchtigkeit, nur den Alarm bei Wasser.
2. Mit einem nassen Tuch und einem Glas Wasser testen. Oben muss bei «ROHR» zuerst «FEUCHT», dann «NASS» stehen.

Ein ausgestecktes Kabel sieht für den Pi gleich aus wie ein trockener Fühler. Darum vor jedem Tauchgang kurz mit nassem Finger testen.

## Software auf dem Pi aktualisieren

Zuerst den Akku der Motoren abziehen. Dann das Repo wie in Schritt 2 auf den Pi kopieren und dort das Setup mit `--force` starten:

```bash
cd ~/tauchroboter-rov && ./setup/install.sh --force
sudo reboot
```

Das überschreibt den Code in `~/rov` und die Dienste. Gemerkte Einstellungen, Fotos und Aufnahmen bleiben. Weil `OSC_HZ` im Code steht, muss dort im Repo der Wert des eigenen PWM-Boards eingetragen sein.

Umgekehrt holt `tools/pull-from-pi.sh` Änderungen, die direkt auf dem Pi entstanden sind, ins Repo (auf dem Mac ausführen, braucht einen SSH-Eintrag `rov`). Vorsicht: Das Skript überschreibt und löscht in `pi/rov/`, was auf dem Pi anders ist oder fehlt. Neuen Code also zuerst auf den Pi bringen.

## Nützliche Befehle auf dem Pi

```bash
journalctl -u rov -f                    # Ausgaben des Steuer-Servers live
journalctl -u mediamtx -f               # Ausgaben des Video-Servers live
sudo systemctl restart rov              # Steuer-Server neu starten (Motoren stoppen dabei)
i2cdetect -y 1                          # PWM-Board suchen: «40» muss erscheinen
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

- **Laufzeitdaten** wie `settings.json` (Videoauflösung, Richtung der Thruster, «Tiefe halten», Trockenwerte des Lecksensors), Fotos und Aufnahmen.

## Lizenz

[MIT](LICENSE): Der Code darf frei verwendet und verändert werden, solange der Lizenztext mit dem Namen dabei bleibt. Die mitgelieferte Bibliothek three.js steht unter ihrer eigenen MIT-Lizenz.
