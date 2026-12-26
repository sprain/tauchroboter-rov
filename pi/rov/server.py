#!/usr/bin/env python3
"""ROV-Steuer-Server: liefert die Bedienseite aus und setzt die Befehle vom iPad
in Motorsignale um. Kommt länger als FAILSAFE_S kein Befehl, stehen alle Motoren.

Ablauf:
  iPad (Safari) --HTTP--> "/"          : holt einmal die Bedienseite index.html
  iPad (Safari) --HTTP--> "/static/…"  : holt Styles und Scripts (hud.css, app.js, …)
  iPad (Safari) --WebSocket--> "/ws"   : schickt 20x pro Sekunde z.B.
        {"m1": 0.42, "surge": 0.42, "yaw": 0.0, "heave": -0.1}
  server.py rechnet m1 = 0.42 in eine Pulsbreite um (1584 µs) und gibt sie ans PCA9685.

Neu (Version 2, Bedienseite mit HUD):
  - "surge", "yaw", "heave" (Schub, Drehen, Auf/Ab) und "armed" (Antrieb scharf?)
    kommen mit. Der Mischer (mixer.py) rechnet daraus die Pulsbreiten:
    im Aufbau «tisch» nur Kanal 0 = Schub, im Aufbau «rov» alle vier Thruster
    mit den Regeln aus dem Simulator. "m1" allein (alte Bedienseite) gilt als Schub.
  - {"sim": true} / {"sim": false} -> Simulation auf dem iPad (Ersatzbild) ein/aus.
    Solange sie an ist, bekommen ALLE Motoren nur «Stopp», egal was sonst kommt
    (auch freigegeben, auch «Tiefe halten», auch nach Neuladen der Seite).
    Nach dem Ausschalten bleibt es bei «Stopp», bis die Seite einmal «gesperrt»
    meldet: So läuft nichts mit einem noch gehaltenen Stick los.
    Bei mehreren Geräten genügt eines mit Simulation, damit alle Motoren stehen.
  - Es fährt immer nur ein Gerät (siehe darf_fahren). Darf ein Gerät nicht, bekommt
    es {"type": "stop", "reason": …}, und die Seite sperrt den Antrieb.
  - {"drive": {"mode": "rov"}} usw. -> Aufbau, «Tiefe halten» und Richtungen
    einstellen (siehe drive_change). Aufbau und Richtungen nur bei stehendem Antrieb.
  - {"ping": 123.4} -> der Server antwortet sofort {"type": "pong", "t": 123.4}.
    Daraus misst das iPad die Reaktionszeit der Verbindung (Latenz).
  - Jede Sekunde schickt der Server Messwerte vom Pi ans iPad
    (Temperatur, Auslastung, Unterspannung). Später kommen Tiefe, Akku usw. dazu.
  - {"focus": "2m"} -> der Server stellt die Kamera-Schärfe um (siehe FOCUS_PRESETS).
    {"focus": "point", "point": [0.4, 0.6]} -> Autofokus auf diese Stelle im Bild.
    Dazu spricht er mit der Steuerschnittstelle (API) von MediaMTX.
  - {"record": true} / {"record": false} -> Aufnahme auf die SD-Karte starten/stoppen.
    Das Aufnehmen erledigt MediaMTX selbst: Es speichert den Videostrom 1:1 als
    MP4-Datei in REC_DIR, ohne neu zu kodieren (kostet kaum Rechenleistung, keine
    Qualitätsverluste). Das Livebild läuft dabei ohne Unterbruch weiter.
  - {"photo": {"rot180": true}} -> Foto in voller Auflösung (4608 × 2592) nach PHOTO_DIR.
    Die Kamera kann nicht gleichzeitig filmen und volle Fotos machen. Darum:
    Videostrom kurz anhalten, Foto mit rpicam-still, Strom wieder starten
    (ca. 4 Sekunden ohne Livebild).
  - {"shutdown": true} -> Pi herunterfahren (Knopf «PI AUSSCHALTEN»).
  - {"reboot": true}   -> Pi neu starten (Knopf «PI NEU STARTEN»).
  - {"video": "1080p30"} -> Video-Auflösung umstellen (siehe VIDEO_MODES). Die Wahl
    wird in settings.json gespeichert und nach jedem Neustart wieder eingestellt.
  - Lecksensor: leck.py misst, leckwaechter.py beurteilt, das Ergebnis geht unter
    "leak" mit den Messwerten ans iPad (trocken / feucht / nass).
    {"leak": "calibrate"} -> trockenen Fühler einmessen (dauert 5 Sekunden).
"""
import asyncio    # erlaubt, mehrere Dinge gleichzeitig zu tun (Web + Überwachung)
import json       # Nachrichten vom iPad sind JSON-Text
import mimetypes  # Dateiendung -> Dateityp (damit Safari das Web-App-Manifest erkennt)
import os         # Systemauslastung abfragen
import pathlib    # Dateipfade
import re         # Dateinamen prüfen
import shutil     # freien Speicherplatz abfragen
import time       # Uhr für die Totmann-Schaltung

from aiohttp import ClientSession, ClientTimeout, web   # Webserver + Web-Anfragen an MediaMTX

from motoren import Motoren, systemd   # Motorausgang mit Wächter (nutzt pca9685.py)
from leckwaechter import Leckwaechter   # Wasser im Rohr?
from mixer import CHANNELS, HOLD_US_CHOICES, THRUSTERS, mix_rov, mix_tisch   # Mischer

# --- Einstellungen -------------------------------------------------------
NEUTRAL_US = 1500     # Motor steht
# Drosselung: wie weit der Stick am Anschlag von «Stopp» (1500 µs) weg darf.
# Der Regler versteht 1000 (voll rückwärts) bis 2000 (voll vorwärts).
# Einstellbar in der Bedienseite (Einstellungen > Steuerung > Drosselung),
# aber nur bei gesperrtem Antrieb. Nach jedem Start des Servers gilt «tisch».
THROTTLE_STEPS = {"tisch": 200, "see": 350, "voll": 500}   # ± µs: 1300–1700 / 1150–1850 / 1000–2000
throttle = "tisch"
                      # = wie weit von 1500 weg der Stick maximal geht (halbe Leistung)
FAILSAFE_S = 0.5      # so lange ohne Befehl -> alles aus

# Antrieb: Aufbau und Mischregeln stehen in mixer.py.
# mode: «tisch» (1 Thruster an Kanal 0) oder «rov» (4 Thruster). Nach jedem Start
# des Servers gilt «tisch»: Dann kann nie ungefragt ein zweiter Kanal laufen.
# Gemerkt (settings.json) werden nur «Tiefe halten» und die Richtungen,
# denn die gehören zum gebauten ROV.
mode = "tisch"
hold_gate_state = {}  # «Tiefe halten»: läuft der Druck je senkrechtem Thruster gerade? (siehe mixer.hold_gate)
drive = {
    "hold": False,                       # «Tiefe halten» an/aus
    "hold_us": 60,                       # Druck nach unten in µs (siehe HOLD_US_CHOICES).
                                         # 60 = wie der Simulator (Rohr umgedreht, ~103 g Auftrieb,
                                         # Tiefe halten 115 g = ~57 g je Hub-Thruster, rückwärts
                                         # laut Schubtabelle ~1 g pro µs). Geschätzt, im Wasser einstellen.
    "dirs": {k: 1 for k in THRUSTERS},   # Einbaurichtung je Thruster: +1 / -1
    "yaw_dir": 1,                        # -1 = Drehen umkehren
}
TELEMETRY_S = 1.0     # so oft Messwerte ans iPad schicken (Sekunden)

# Fokus-Stufen. Die Kamera (Camera Module 3) misst die Schärfe in «Dioptrien»:
# Wert = 1 / Entfernung in Metern. 0 = unendlich, 0.5 = 2 m, 1 = 1 m, 2 = 50 cm.
# None = Autofokus (die Kamera stellt laufend selbst scharf).
# Hinweis fürs Wasser: Hinter einer flachen Scheibe wirken Dinge etwa 1/4 näher.
# Ein Fisch in 2 m Abstand braucht dann eher die Einstellung für 1,5 m.
FOCUS_PRESETS = {"auto": None, "inf": 0.0, "2m": 0.5, "1m": 1.0, "50cm": 2.0}
# Steuerschnittstelle von MediaMTX, nur vom Pi selbst aus erreichbar (127.0.0.1)
MTX_API = "http://127.0.0.1:9997/v3/config/paths/patch/cam"
MTX_GET = "http://127.0.0.1:9997/v3/config/paths/get/cam"

# Aufnahmen: Ordner auf der SD-Karte und Dateiname. MediaMTX ersetzt
# %path durch «cam» und %Y-%m-%d_%H-%M-%S durch Datum und Uhrzeit,
# z.B. ~/recordings/cam_2026-12-13_14-01-20.mp4
# Pfade relativ zum Home-Ordner des Benutzers, unter dem der Server läuft
# (kein fest eingetragener Benutzername).
HOME = pathlib.Path.home()
REC_DIR = HOME / "recordings"
REC_SETTINGS = {
    "recordPath": str(REC_DIR / "%path_%Y-%m-%d_%H-%M-%S"),
    "recordFormat": "fmp4",            # MP4, das auch bei Stromausfall lesbar bleibt
    "recordSegmentDuration": "24h",    # eine Datei pro Aufnahme (nicht stündlich teilen)
    "recordDeleteAfter": "0s",         # NIE automatisch löschen (MediaMTX löscht sonst nach 1 Tag!)
}

mimetypes.add_type("application/manifest+json", ".webmanifest")

HERE = pathlib.Path(__file__).parent   # Ordner, in dem server.py liegt (~/rov)
last_nonzero = 0.0    # Zeitpunkt des letzten Befehls, bei dem ein Motor laufen sollte
focus = "auto"        # aktuelle Fokus-Stufe (Schlüssel aus FOCUS_PRESETS)
focus_busy = False    # True, solange gerade umgestellt wird
photo_busy = False    # True, solange ein Foto gemacht wird

# Video-Stufen: Name -> (Breite, Höhe, Bilder pro Sekunde, Datenrate in Bit/s).
# Mehr Pixel = schärfer, aber mehr Daten. Mehr Bilder/s = flüssiger bei Bewegung.
# 1080p ist das Maximum, das der Video-Chip des Pi 4 schafft.
VIDEO_MODES = {
    "720p30":  (1280, 720, 30, 5_000_000),
    "720p60":  (1280, 720, 60, 8_000_000),
    "1080p30": (1920, 1080, 30, 10_000_000),
}
SETTINGS_FILE = pathlib.Path(__file__).parent / "settings.json"   # gemerkte Einstellungen
video_mode = None     # aktuelle Video-Stufe (None = unbekannt)
PHOTO_DIR = HOME / "photos"
rec_started = None    # Zeitpunkt (time.monotonic) des Aufnahmestarts, None = keine Aufnahme
START_TIME = time.monotonic()          # für die Anzeige «läuft seit …»


# --- Wer darf fahren? ----------------------------------------------------
# Immer nur EIN Gerät. Es bekommt die Steuerung, wenn es zuerst «gesperrt» und
# dann «freigegeben» meldet, und gibt sie beim Sperren wieder ab. Meldet es sich
# FAILSAFE_S lang nicht, kann ein anderes Gerät übernehmen.
bereit = set()        # Geräte, die seit der letzten Aufhebung «gesperrt» gemeldet haben
fahrer = None         # Gerät (Verbindung), das gerade fährt
fahrer_zeit = 0.0     # wann es sich zuletzt gemeldet hat
sims = set()          # Geräte, auf denen die Simulation läuft (eines genügt: Motoren aus)


def freigabe_aufheben():
    """Alle müssen neu freigeben: So läuft nichts mit einem noch gehaltenen Stick los.
    Wird auch vom Motor-Wächter aufgerufen (Board ausgefallen)."""
    global fahrer
    fahrer = None
    bereit.clear()


def sim_melden(ws, an):
    """Simulation auf diesem Gerät ein/aus (siehe Kopf der Datei)."""
    if an == (ws in sims):
        return
    (sims.add if an else sims.discard)(ws)
    freigabe_aufheben()
    all_neutral()
    print(f"Simulation {'an: Motoren bleiben auf Stopp' if sims else 'aus'}", flush=True)


def darf_fahren(ws, armed):
    """Prüft einen Fahrbefehl. Rückgabe: (fahren?, Grund für ein Nein oder None)."""
    global fahrer, fahrer_zeit
    now = time.monotonic()
    if not armed:
        bereit.add(ws)
        if fahrer is ws:
            fahrer = None
        return False, None
    if sims:                                   # im eigenen Simulator ist «freigegeben» normal
        return False, None if ws in sims else "SIMULATION AUF ANDEREM GERÄT"
    if fahrer is not None and fahrer is not ws and now - fahrer_zeit < FAILSAFE_S:
        bereit.discard(ws)
        return False, "ANDERES GERÄT STEUERT"
    if fahrer is not ws and ws not in bereit:
        return False, "MOTOR-BOARD GESTÖRT" if motoren.stoerung else "BITTE NEU FREIGEBEN"
    fahrer, fahrer_zeit = ws, now
    return True, None


# Motorausgang. Findet er kein Board, zeigt er die Werte nur an (Trockenmodus).
motoren = Motoren(CHANNELS, NEUTRAL_US, FAILSAFE_S, freigabe_aufheben)


def num(data, key):
    """Zahl aus der Nachricht lesen; fehlt sie oder ist sie kaputt: 0."""
    try:
        x = float(data.get(key, 0))
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return x if x == x else 0.0          # NaN (x != x) -> 0


def motor_outputs(data):
    """Nachricht vom iPad -> {Kanal: µs} für alle vier Kanäle.
    Nur aufrufen, wenn darf_fahren() ja gesagt hat (freigegeben, keine Simulation)."""
    step = THROTTLE_STEPS[throttle]
    surge = num(data, "surge") if "surge" in data else num(data, "m1")
    if mode == "tisch":
        return mix_tisch(surge, step)
    # «Tiefe halten» nur im ROV-Aufbau und nur wenn eingeschaltet
    hold_us = drive["hold_us"] if drive["hold"] else 0
    return mix_rov(surge, num(data, "yaw"), num(data, "heave"), step, drive["dirs"],
                   yaw_dir=drive["yaw_dir"], hold_us=hold_us, voll=throttle == "voll",
                   gate=hold_gate_state)


def drive_change(want):
    """Antriebs-Einstellung ändern. Gibt eine Fehlermeldung zurück oder None.

    {"mode": "tisch"|"rov"}, {"dir": ["V1", -1]}, {"yaw_dir": -1}
        -> nur, wenn seit 1 s kein Motor laufen sollte
    {"hold": true|false}, {"hold_us": 50}
        -> jederzeit (bewusste Wahl in den Einstellungen)
    """
    global mode
    if not isinstance(want, dict):
        return "unbekannt"
    busy = time.monotonic() - last_nonzero < 1.0
    if "mode" in want:
        if want["mode"] not in ("tisch", "rov"):
            return "unbekannt"
        if busy:
            return "antrieb aktiv"
        mode = want["mode"]
        all_neutral()
    elif "dir" in want:
        name, d = (want["dir"] + [None, None])[:2] if isinstance(want["dir"], list) else (None, None)
        if not isinstance(name, str) or name not in THRUSTERS or d not in (1, -1):
            return "unbekannt"
        if busy:
            return "antrieb aktiv"
        drive["dirs"][name] = d
    elif "yaw_dir" in want:
        if want["yaw_dir"] not in (1, -1):
            return "unbekannt"
        if busy:
            return "antrieb aktiv"
        drive["yaw_dir"] = want["yaw_dir"]
    elif "hold" in want:
        if not isinstance(want["hold"], bool):
            return "unbekannt"
        drive["hold"] = want["hold"]
    elif "hold_us" in want:
        if want["hold_us"] not in HOLD_US_CHOICES:
            return "unbekannt"
        drive["hold_us"] = want["hold_us"]
    else:
        return "unbekannt"
    save_settings(drive=drive)
    print(f"Antrieb: Aufbau {mode}, {drive}", flush=True)
    return None


def drive_state():
    """Für die Bedienseite: aktueller Aufbau und Antriebs-Einstellungen."""
    return {"mode": mode, **drive}


def all_neutral():
    """Alle Motoren auf Stopp (1500 µs)."""
    motoren.stopp()


async def mtx_patch(body):
    """Einstellungen von MediaMTX ändern (nur die genannten, der Rest bleibt).
    Wirft einen Fehler, wenn MediaMTX nicht mit «ok» antwortet."""
    async with ClientSession(timeout=ClientTimeout(total=3)) as http:
        async with http.patch(MTX_API, json=body) as resp:
            if resp.status != 200:
                raise RuntimeError(f"MediaMTX antwortet {resp.status}: {await resp.text()}")


async def set_recording(on):
    """Aufnahme starten (on=True) oder stoppen (on=False)."""
    global rec_started
    if on:
        REC_DIR.mkdir(parents=True, exist_ok=True)       # Ordner anlegen, falls nötig
        await mtx_patch({"record": True, **REC_SETTINGS})
        rec_started = time.monotonic()
        print("Aufnahme gestartet", flush=True)
    else:
        await mtx_patch({"record": False})
        rec_started = None
        print("Aufnahme gestoppt", flush=True)


async def sync_recording():
    """Bei MediaMTX nachfragen, ob wirklich aufgenommen wird. Nötig, falls
    MediaMTX neu gestartet wurde (dann ist die Aufnahme aus)."""
    global rec_started
    try:
        async with ClientSession(timeout=ClientTimeout(total=1)) as http:
            async with http.get(MTX_GET) as resp:
                active = (await resp.json()).get("record", False)
    except Exception:
        return                                   # API nicht erreichbar: nichts ändern
    if active and rec_started is None:
        rec_started = time.monotonic()           # läuft schon (z.B. nach Server-Neustart)
    elif not active:
        rec_started = None


FOCUS_POINT_SIZE = 0.2   # Fokusfeld bei «Tipp aufs Bild»: 20 % der Bildbreite/-höhe


async def set_focus(preset, point=None):
    """Kamera-Schärfe umstellen. Wirft einen Fehler, wenn es nicht klappt.

    preset = Schlüssel aus FOCUS_PRESETS, oder "point" mit point = (x, y):
    Autofokus nur auf eine Stelle im Bild (0..1, links oben = 0,0). Die Kamera
    stellt dann laufend auf das scharf, was in diesem kleinen Feld liegt.

    Achtung: MediaMTX muss dafür die Kamera kurz neu starten (auch in der
    neuesten Version lässt sich der Fokus nicht im laufenden Betrieb ändern).
    Das Bild ist 1–3 Sekunden weg; die Bedienseite verbindet sich danach selbst neu."""
    global focus, focus_busy
    if preset == "point":
        x, y = (min(1.0, max(0.0, float(v))) for v in point)
        half = FOCUS_POINT_SIZE / 2
        # Feld so verschieben, dass es ganz im Bild liegt
        x0 = min(1 - FOCUS_POINT_SIZE, max(0.0, x - half))
        y0 = min(1 - FOCUS_POINT_SIZE, max(0.0, y - half))
        body = {"rpiCameraAfMode": "continuous",
                "rpiCameraAfWindow": f"{x0:.3f},{y0:.3f},{FOCUS_POINT_SIZE},{FOCUS_POINT_SIZE}"}
    else:
        lens = FOCUS_PRESETS[preset]       # KeyError bei unbekannter Stufe
        if lens is None:
            body = {"rpiCameraAfMode": "continuous"}        # Autofokus dauernd
        else:
            body = {"rpiCameraAfMode": "manual", "rpiCameraLensPosition": lens}
        body["rpiCameraAfWindow"] = ""                      # wieder ganzes Bild
    focus_busy = True
    try:
        # PATCH = «ändere nur diese Werte, lass den Rest der Einstellungen»
        await mtx_patch(body)
        focus = preset
        print(f"Fokus: {preset}", flush=True)
    finally:
        focus_busy = False


# --- Messwerte vom Pi ----------------------------------------------------
def cpu_temp():
    """Temperatur des Pi-Prozessors in °C. Im dichten Gehäuse wichtig:
    ab etwa 80 °C bremst sich der Pi selbst (Bild ruckelt)."""
    try:
        # Linux schreibt die Temperatur in Tausendstel Grad in diese Datei
        raw = pathlib.Path("/sys/class/thermal/thermal_zone0/temp").read_text()
        return round(int(raw) / 1000, 1)
    except (OSError, ValueError):
        return None


async def throttled():
    """Fragt den Pi, ob die Stromversorgung zu schwach ist (Unterspannung).
    Antwort von vcgencmd z.B. 'throttled=0x50005'. Bit 0 = jetzt gerade
    Unterspannung, Bit 16 = seit dem Start einmal Unterspannung gehabt.
    Bei einem ROV mit Akku und langem Kabel ein wichtiges Warnzeichen."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "vcgencmd", "get_throttled",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), 1)
        except asyncio.TimeoutError:       # hängt: nicht warten, sonst käme kein Leckalarm mehr
            proc.kill()
            return None
        value = int(out.decode().strip().split("=")[1], 16)   # '0x50005' -> Zahl
        return {"now": bool(value & 0x1), "since_boot": bool(value & 0x10000)}
    except (OSError, ValueError, IndexError):
        return None   # vcgencmd fehlt oder Antwort unverständlich


async def telemetry_loop(ws):
    """Schickt jede Sekunde die Messwerte an ein verbundenes iPad."""
    while not ws.closed:
        await sync_recording()                     # Aufnahme-Zustand bei MediaMTX prüfen
        msg = {
            "type": "telemetry",
            "cpu_temp": cpu_temp(),                 # °C
            "load": round(os.getloadavg()[0], 2),   # Auslastung (1.0 = ein Kern voll)
            "power": await throttled(),             # Unterspannung ja/nein
            "dry_run": motoren.board is None,       # True = kein PWM-Board dran
            "pwm_error": motoren.stoerung,          # True = Board war da, antwortet nicht
            "uptime": int(time.monotonic() - START_TIME),   # Sekunden seit Serverstart
            "focus": focus,                         # aktuelle Fokus-Stufe
            "throttle": throttle,                   # aktuelle Drosselung
            "drive": drive_state(),                 # Aufbau, Tiefe halten, Richtungen
            "sim": ws in sims,                      # Simulation auf diesem Gerät an = Motoren gesperrt
            # Aufnahme: läuft sie, seit wie vielen Sekunden, wie viel Platz frei
            "recording": rec_started is not None,
            "rec_seconds": int(time.monotonic() - rec_started) if rec_started else 0,
            "free_gb": round(shutil.disk_usage(HOME).free / 1e9, 1),
            "video": video_mode,                    # aktuelle Video-Stufe, z.B. "1080p30"
            # Platzhalter für später: Tiefe, Wassertemperatur, Akku, Kompass.
            # None heisst für die Bedienseite «noch kein Sensor».
            "leak": leck.stand(),                   # Lecksensor: trocken / feucht / nass
            "depth_m": None, "water_temp": None, "battery_v": None, "heading": None,
        }
        try:
            await ws.send_json(msg)
        except ConnectionError:
            break                                  # iPad weg -> aufhören
        await asyncio.sleep(TELEMETRY_S)


# --- Webseiten -----------------------------------------------------------
@web.middleware
async def no_cache(request, handler):
    """Sagt Safari: «Diese Dateien immer frisch holen.» Sonst sieht man nach
    einer Änderung am Code noch lange die alte Bedienseite."""
    resp = await handler(request)
    if not isinstance(resp, web.WebSocketResponse):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


async def upload(request):
    """Fotos und Videos, die das iPad selbst gemacht hat, auf der SD-Karte ablegen.
    Aufruf: POST /upload?name=foto_2026-12-13_14-05-00.jpg  (Inhalt = die Datei)
    Fotos landen in ~/photos, Videos in ~/recordings."""
    name = request.query.get("name", "")
    # Nur erwartete Namen zulassen (verhindert z.B. «../../etwas» als Dateiname)
    if not re.fullmatch(r"(foto|ipad)_[0-9_-]+\.(jpg|mp4|webm)", name):
        return web.json_response({"ok": False, "error": "ungültiger Name"}, status=400)
    folder = PHOTO_DIR if name.endswith(".jpg") else REC_DIR
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / name
    size = 0
    # Stück für Stück auf die Karte schreiben (Videos können gross sein)
    with open(path, "wb") as f:
        async for chunk in request.content.iter_chunked(1 << 20):
            f.write(chunk)
            size += len(chunk)
    print(f"Vom iPad gespeichert: {path} ({size // 1000} kB)", flush=True)
    return web.json_response({"ok": True, "file": name, "bytes": size})


# --- Dateien auf der SD-Karte (für die Galerie auf dem iPad) ----------------
MEDIA = {"photos": PHOTO_DIR, "recordings": REC_DIR}   # Ordnername in der Adresse -> Ordner
MEDIA_EXT = {".jpg": "photo", ".mp4": "video", ".webm": "video"}


async def list_files(request):
    """GET /files -> Liste aller Fotos und Videos, neueste zuerst."""
    out = []
    for folder_name, folder in MEDIA.items():
        if not folder.exists():
            continue
        for f in folder.iterdir():
            kind = MEDIA_EXT.get(f.suffix.lower())
            if not kind or not f.is_file():
                continue
            st = f.stat()
            out.append({
                "name": f.name, "folder": folder_name, "kind": kind,
                "size": st.st_size, "mtime": int(st.st_mtime),
                "url": f"/media/{folder_name}/{f.name}",   # zum Anschauen/Herunterladen
            })
    out.sort(key=lambda x: x["mtime"], reverse=True)
    free = shutil.disk_usage(HOME).free
    return web.json_response({"files": out, "free_gb": round(free / 1e9, 1)})


def media_path(folder_name, name):
    """Pfad zu einer Datei – nur in unseren beiden Ordnern und nur mit harmlosem Namen."""
    folder = MEDIA.get(folder_name)
    if folder is None or not re.fullmatch(r"[\w.-]+", name) or name.startswith("."):
        return None
    path = folder / name
    return path if path.is_file() else None


async def get_media(request):
    """GET /media/<ordner>/<datei> -> die Datei selbst. Unterstützt «Range»,
    d.h. ein Video kann man vorspulen, ohne alles zu laden."""
    path = media_path(request.match_info["folder"], request.match_info["name"])
    if path is None:
        raise web.HTTPNotFound()
    return web.FileResponse(path)


async def delete_media(request):
    """DELETE /media/<ordner>/<datei> -> Datei auf der SD-Karte löschen."""
    path = media_path(request.match_info["folder"], request.match_info["name"])
    if path is None:
        raise web.HTTPNotFound()
    path.unlink()
    print(f"Gelöscht: {path}", flush=True)
    return web.json_response({"ok": True})


async def delete_all(request):
    """DELETE /files -> ALLE Fotos und Videos auf der SD-Karte löschen.
    Ausnahme: Läuft gerade eine Aufnahme, bleibt deren Datei stehen."""
    rec_since = time.time() - (time.monotonic() - rec_started) - 5 if rec_started else None
    deleted = kept = 0
    for folder in MEDIA.values():
        if not folder.exists():
            continue
        for f in folder.iterdir():
            if not f.is_file() or f.suffix.lower() not in MEDIA_EXT:
                continue
            if rec_since and folder == REC_DIR and f.stat().st_mtime >= rec_since:
                kept += 1                       # das ist die laufende Aufnahme
                continue
            f.unlink()
            deleted += 1
    print(f"Alles gelöscht: {deleted} Dateien ({kept} behalten)", flush=True)
    return web.json_response({"ok": True, "deleted": deleted, "kept": kept})


async def index(request):
    """Aufruf von http://rov.local:8080/ -> Bedienseite ausliefern."""
    return web.FileResponse(HERE / "static" / "index.html")


async def ws_handler(request):
    """Dauerverbindung zum iPad. Läuft, solange die Bedienseite offen ist."""
    global last_nonzero, throttle, fahrer
    gemeldet = 0.0        # wann zuletzt «du darfst nicht fahren» geschickt
    # heartbeat=2: alle 2 s ein Lebenszeichen; antwortet das iPad nicht, wird getrennt
    ws = web.WebSocketResponse(heartbeat=2)
    await ws.prepare(request)
    print("iPad verbunden", flush=True)
    telemetry = asyncio.create_task(telemetry_loop(ws))   # Messwerte parallel senden
    try:
        async for msg in ws:                       # jede eintreffende Nachricht
            if msg.type != web.WSMsgType.TEXT:
                continue                           # nur Text interessiert
            try:
                data = json.loads(msg.data)        # z.B. {"m1": 0.42}
            except ValueError:
                continue                           # kaputte Nachricht ignorieren
            if not isinstance(data, dict):
                continue

            # Latenz-Messung: Zeitstempel sofort unverändert zurückschicken
            if "ping" in data:
                await ws.send_json({"type": "pong", "t": data["ping"]})

            # Fokus umstellen (läuft im Hintergrund weiter, damit die
            # Motorbefehle in der Zwischenzeit nicht warten müssen)
            if "focus" in data and not focus_busy:
                asyncio.create_task(focus_task(ws, data["focus"], data.get("point")))

            # Pi ausschalten (nur bei gesperrtem Antrieb, das prüft die Bedienseite)
            if data.get("shutdown") is True:
                asyncio.create_task(power_task(ws, "poweroff"))
            # Pi neu starten (Knopf «PI NEU STARTEN»)
            if data.get("reboot") is True:
                asyncio.create_task(power_task(ws, "reboot"))

            # Aufnahme starten/stoppen
            if "record" in data:
                asyncio.create_task(record_task(ws, bool(data["record"])))

            # Foto in voller Auflösung
            # Drosselung ändern – nur, wenn seit 1 s kein Motor laufen sollte
            # (die Bedienseite schickt es ohnehin nur bei gesperrtem Antrieb)
            if "throttle" in data:
                want = data["throttle"]
                if not isinstance(want, str) or want not in THROTTLE_STEPS:
                    await ws.send_json({"type": "throttle", "ok": False, "error": "unbekannte Stufe"})
                elif time.monotonic() - last_nonzero < 1.0:
                    await ws.send_json({"type": "throttle", "ok": False, "error": "antrieb aktiv"})
                else:
                    throttle = want
                    print(f"Drosselung: {throttle} (±{THROTTLE_STEPS[throttle]} µs)", flush=True)
                    await ws.send_json({"type": "throttle", "ok": True, "throttle": throttle})

            # Simulation ein/aus (siehe Kopf der Datei)
            if isinstance(data.get("sim"), bool):
                sim_melden(ws, data["sim"])

            # Antrieb: Aufbau (Tisch/ROV), Tiefe halten, Richtungen
            if "drive" in data:
                err = drive_change(data["drive"])
                await ws.send_json({"type": "drive", "ok": err is None, "error": err,
                                    "drive": drive_state()})

            # Lecksensor einmessen (Fühler muss trocken sein)
            if data.get("leak") == "calibrate":
                asyncio.create_task(leak_task(ws))

            if "video" in data:
                asyncio.create_task(video_task(ws, data["video"]))

            if "photo" in data and not photo_busy:
                opts = data["photo"] if isinstance(data["photo"], dict) else {}
                asyncio.create_task(photo_task(ws, bool(opts.get("rot180"))))

            # Motorbefehle. Nur wenn wirklich ein Motorwert dabei ist, zählt
            # die Nachricht für die Totmann-Schaltung (ein Ping allein nicht).
            if "surge" in data or "m1" in data:
                ja, grund = darf_fahren(ws, data.get("armed") is True)
                if not ja:
                    # Nicht dieses Gerät fährt. Stopp, ausser ein anderes fährt gerade.
                    if fahrer is None:
                        hold_gate_state.clear()
                        all_neutral()
                    # Der Seite sagen, dass sie sperren soll (höchstens 2x pro Sekunde)
                    if grund and time.monotonic() - gemeldet > 0.5:
                        gemeldet = time.monotonic()
                        await ws.send_json({"type": "stop", "reason": grund})
                    continue
                out = motor_outputs(data)          # {Kanal: µs}
                motoren.setzen(out)                # ans Board, stellt auch die Totmann-Uhr zurück
                # Läuft irgendein Motor (auch durch «Tiefe halten»)? Dann sind
                # Umschalten von Aufbau, Richtung und Drosselung 1 s lang gesperrt.
                if any(us != NEUTRAL_US for us in out.values()):
                    last_nonzero = time.monotonic()
    finally:
        # Verbindung zu Ende (Seite zu, WLAN weg, Fehler): sofort alles stoppen,
        # ausser ein anderes Gerät fährt gerade
        telemetry.cancel()
        if fahrer is ws:
            fahrer = None
        sim_melden(ws, False)
        bereit.discard(ws)
        if fahrer is None:
            all_neutral()
        print("iPad getrennt", flush=True)
    return ws


def load_settings():
    """Gemerkte Einstellungen lesen (leer, falls es die Datei noch nicht gibt)."""
    try:
        data = json.loads(SETTINGS_FILE.read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_settings(**changes):
    """Einstellungen ergänzen und speichern."""
    data = load_settings()
    data.update(changes)
    # Zuerst eine neue Datei ganz schreiben, dann die alte ersetzen. Sonst wären bei
    # Stromausfall mitten im Schreiben alle Einstellungen weg, auch die Drehrichtungen.
    neu = SETTINGS_FILE.with_suffix(".neu")
    with open(neu, "w") as f:
        f.write(json.dumps(data, indent=2))
        f.flush()
        os.fsync(f.fileno())
    os.replace(neu, SETTINGS_FILE)


leck = Leckwaechter()   # wird beim Serverstart eingerichtet (siehe leck_dienst)


async def leck_dienst(app):
    """Lecksensor beim Serverstart ein-, beim Beenden ausschalten."""
    saved = load_settings().get("leak_dry_ms")
    if isinstance(saved, dict):                    # gemerkte Trockenwerte übernehmen
        leck.trocken = {n: v for n, v in saved.items() if isinstance(v, (int, float)) and v > 0}
    task = asyncio.create_task(leck.laufen())
    yield
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)   # warten, bis leck.py beendet ist


async def leak_task(ws):
    """Lecksensor einmessen und dem iPad melden, ob es geklappt hat."""
    try:
        save_settings(leak_dry_ms=await leck.einmessen())
        reply = {"type": "leak", "ok": True}
    except Exception as err:
        print(f"Lecksensor einmessen: {err}", flush=True)
        reply = {"type": "leak", "ok": False, "error": str(err)}
    if not ws.closed:
        await ws.send_json(reply)


def load_drive():
    """Gemerkte Antriebs-Einstellungen übernehmen, aber nur gültige Werte."""
    saved = load_settings().get("drive", {})
    if not isinstance(saved, dict):
        return
    if isinstance(saved.get("hold"), bool):
        drive["hold"] = saved["hold"]
    if saved.get("hold_us") in HOLD_US_CHOICES:
        drive["hold_us"] = saved["hold_us"]
    if saved.get("yaw_dir") in (1, -1):
        drive["yaw_dir"] = saved["yaw_dir"]
    dirs = saved.get("dirs")
    for name, d in (dirs if isinstance(dirs, dict) else {}).items():
        if name in THRUSTERS and d in (1, -1):
            drive["dirs"][name] = d


async def current_video_mode():
    """Bei MediaMTX nachfragen, welche Auflösung gerade läuft."""
    async with ClientSession(timeout=ClientTimeout(total=2)) as http:
        async with http.get(MTX_GET) as resp:
            c = await resp.json()
    now = (c.get("rpiCameraWidth"), c.get("rpiCameraHeight"), c.get("rpiCameraFPS"))
    for name, (w, h, fps, _) in VIDEO_MODES.items():
        if now == (w, h, fps):
            return name
    return None


async def set_video_mode(name):
    """Auflösung umstellen. Die Kamera startet dafür neu (1–3 s kein Bild)."""
    global video_mode
    w, h, fps, bitrate = VIDEO_MODES[name]          # KeyError bei unbekannter Stufe
    await mtx_patch({"rpiCameraWidth": w, "rpiCameraHeight": h,
                     "rpiCameraFPS": fps, "rpiCameraBitrate": bitrate})
    video_mode = name
    save_settings(video_mode=name)
    print(f"Video: {name}", flush=True)


async def restore_video_mode(app):
    """Beim Serverstart: gemerkte Auflösung wieder einstellen (falls nötig)."""
    async def restore():
        global video_mode
        wanted = load_settings().get("video_mode")
        for _ in range(10):             # MediaMTX braucht nach dem Booten evtl. etwas länger
            try:
                video_mode = await current_video_mode()
                if wanted in VIDEO_MODES and wanted != video_mode:
                    await set_video_mode(wanted)
                return
            except Exception:
                await asyncio.sleep(3)

    # Im Hintergrund, damit der Server sofort bereit ist
    task = asyncio.create_task(restore())
    yield
    task.cancel()


async def video_task(ws, name):
    """Auflösung umstellen und dem iPad melden, ob es geklappt hat."""
    try:
        if rec_started is not None:
            raise RuntimeError("nicht während der Aufnahme")
        await set_video_mode(name)
        reply = {"type": "video", "ok": True, "video": name}
    except Exception as err:
        print(f"Video-Fehler: {err}", flush=True)
        reply = {"type": "video", "ok": False, "error": str(err)}
    if not ws.closed:
        await ws.send_json(reply)


async def take_photo(rot180):
    """Foto in voller Auflösung. Gibt den Dateinamen zurück."""
    global photo_busy
    photo_busy = True
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    path = PHOTO_DIR / time.strftime("foto_%Y-%m-%d_%H-%M-%S.jpg")
    cmd = ["rpicam-still", "-n",          # -n: kein Vorschaufenster
           "-t", "1200",                  # 1,2 s: Belichtung und Weissabgleich einpendeln lassen
           "--width", "4608", "--height", "2592",
           "-q", "93",                    # JPEG-Qualität (0-100)
           "-o", str(path)]
    if rot180:
        cmd += ["--rotation", "180"]      # gleich gedreht wie auf dem iPad
    # Schärfe wie im Video: Autofokus genau beim Auslösen, oder feste Stufe
    lens = FOCUS_PRESETS.get(focus)
    if lens is None:
        cmd += ["--autofocus-mode", "auto", "--autofocus-on-capture"]
    else:
        cmd += ["--autofocus-mode", "manual", "--lens-position", str(lens)]
    try:
        # 1. Videostrom anhalten: MediaMTX gibt die Kamera frei
        await mtx_patch({"source": "publisher"})
        await asyncio.sleep(0.5)
        # 2. Foto machen (höchstens 15 s warten)
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        await asyncio.wait_for(proc.wait(), timeout=15)
        if proc.returncode != 0 or not path.exists():
            raise RuntimeError("rpicam-still hat kein Foto gemacht")
        print(f"Foto: {path.name}", flush=True)
        return path.name
    finally:
        # 3. Videostrom IMMER wieder starten, auch wenn etwas schiefging
        try:
            await mtx_patch({"source": "rpiCamera"})
        finally:
            photo_busy = False


async def photo_task(ws, rot180):
    """Foto machen und dem iPad melden, ob es geklappt hat."""
    try:
        name = await take_photo(rot180)
        reply = {"type": "photo", "ok": True, "file": name}
    except Exception as err:
        print(f"Foto-Fehler: {err}", flush=True)
        reply = {"type": "photo", "ok": False, "error": str(err)}
    if not ws.closed:
        await ws.send_json(reply)


async def power_task(ws, action):
    """Pi ausschalten (action="poweroff") oder neu starten (action="reboot").
    Braucht je eine sudo-Erlaubnis ohne Passwort, einmalig eingerichtet in
    /etc/sudoers.d/ (rov-poweroff bzw. rov-reboot)."""
    reply_type = "shutdown" if action == "poweroff" else "reboot"
    if time.monotonic() - last_nonzero < 1.0:       # ein (anderes) Gerät fährt gerade
        await ws.send_json({"type": reply_type, "ok": False, "error": "antrieb aktiv"})
        return
    freigabe_aufheben()
    all_neutral()                                   # Motoren sicher aus
    if rec_started is not None:
        try:
            await set_recording(False)              # laufende Aufnahme sauber beenden
        except Exception:
            pass
    # Erst prüfen, ob wir OHNE Passwort dürfen: In der Liste der sudo-Rechte
    # (-n = nie nach Passwort fragen, -l = nur auflisten) muss eine Zeile mit
    # NOPASSWD und genau diesem Befehl stehen. (Ein allgemeines «darf alles mit
    # Passwort» reicht nicht – das Passwort kann hier niemand eintippen.)
    check = await asyncio.create_subprocess_exec(
        "sudo", "-n", "-l", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out, _ = await check.communicate()
    allowed = any("NOPASSWD" in line and f"/usr/bin/systemctl {action}" in line
                  for line in out.decode(errors="replace").splitlines())
    if not allowed:
        await ws.send_json({"type": reply_type, "ok": False, "error": "keine Erlaubnis"})
        return
    await ws.send_json({"type": reply_type, "ok": True})
    print("Pi wird " + ("ausgeschaltet" if action == "poweroff" else "neu gestartet"), flush=True)
    await asyncio.sleep(1)                          # Antwort noch zum iPad schicken
    await asyncio.create_subprocess_exec("sudo", "-n", "/usr/bin/systemctl", action)


async def record_task(ws, on):
    """Aufnahme schalten und dem iPad melden, ob es geklappt hat."""
    try:
        await set_recording(on)
        reply = {"type": "record", "ok": True, "recording": on}
    except Exception as err:
        print(f"Aufnahme-Fehler: {err}", flush=True)
        reply = {"type": "record", "ok": False, "error": "MediaMTX-API nicht erreichbar"}
    if not ws.closed:
        await ws.send_json(reply)


async def focus_task(ws, preset, point=None):
    """Fokus stellen und dem iPad melden, ob es geklappt hat."""
    try:
        await set_focus(preset, point)
        reply = {"type": "focus", "ok": True, "focus": preset}
    except (KeyError, TypeError, ValueError):
        reply = {"type": "focus", "ok": False, "error": "unbekannte Stufe"}
    except Exception as err:   # z.B. API von MediaMTX nicht eingeschaltet
        print(f"Fokus-Fehler: {err}", flush=True)
        reply = {"type": "focus", "ok": False, "error": "MediaMTX-API nicht erreichbar"}
    if not ws.closed:
        await ws.send_json(reply)


async def failsafe(app):
    """Totmann-Schaltung: Der Wächter in motoren.py stoppt nach FAILSAFE_S ohne
    Befehl. Hier wird er gestartet, und der Webserver meldet ihm, dass er lebt."""
    async def puls():
        while True:
            motoren.lebt()
            await asyncio.sleep(0.5)

    motoren.start()   # Regler brauchen beim Start ein Neutral-Signal
    load_drive()      # gemerkte Richtungen und «Tiefe halten» übernehmen
    task = asyncio.create_task(puls())
    systemd("READY=1")                             # systemd: ab jetzt überwachen
    yield                                          # ... hier läuft der Server ...
    task.cancel()
    motoren.ende()                                 # beim Beenden: Motoren sicher aus


# --- Webserver zusammenbauen ---------------------------------------------
app = web.Application(middlewares=[no_cache])
app.router.add_get("/", index)                         # Bedienseite
app.router.add_get("/ws", ws_handler)                  # Steuerbefehle
app.router.add_post("/upload", upload)                 # iPad-Fotos/-Videos auf die SD-Karte
app.router.add_get("/files", list_files)               # Galerie: Liste der Dateien
app.router.add_delete("/files", delete_all)            # Galerie: alles löschen
app.router.add_get("/media/{folder}/{name}", get_media)        # Galerie: Datei anschauen
app.router.add_delete("/media/{folder}/{name}", delete_media)  # Galerie: Datei löschen
app.router.add_static("/static/", HERE / "static")     # CSS und JavaScript
app.cleanup_ctx.append(failsafe)       # Totmann beim Start ein-, beim Ende ausschalten
app.cleanup_ctx.append(leck_dienst)    # Lecksensor starten und beim Ende stoppen
app.cleanup_ctx.append(restore_video_mode)   # gemerkte Auflösung beim Start einstellen

if __name__ == "__main__":
    web.run_app(app, port=8080)        # erreichbar unter http://rov.local:8080
