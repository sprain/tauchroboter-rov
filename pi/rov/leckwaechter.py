"""Leckwächter: macht aus den Messwerten von leck.py eine klare Aussage.

Zustand je Fühler:
  "trocken"  alles gut
  "feucht"   Warnung: Die Haltezeit ist unter die Hälfte vom Trockenwert gefallen
  "nass"     Alarm: Wasser verbindet die Drähte
  None       keine Messwerte (leck.py läuft nicht)

Die Warnung «feucht» gibt es nur, wenn der Fühler eingemessen ist. Der Alarm
«nass» funktioniert immer. Ein Fühler, der gar nicht eingesteckt ist, sieht für
den Pi gleich aus wie ein trockener. Darum vor dem Tauchen kurz mit einem nassen
Finger testen.
"""
import asyncio
import json
import pathlib
import statistics
import time
from collections import deque

PROGRAMM = pathlib.Path(__file__).parent / "leck.py"
PYTHON = "/usr/bin/python3"   # System-Python, weil nur dort lgpio dabei ist

NASS_AB = 8              # so viele der 10 Proben müssen nass sein
NASS_BESTAETIGT = 2      # so oft hintereinander (rund 1 Sekunde), dann Alarm
FEUCHT_ANTEIL = 0.5      # feucht: Haltezeit unter der Hälfte vom Trockenwert
TROCKEN_ANTEIL = 0.7     # erst über 70 % gilt es wieder als trocken (kein Flackern)
GLAETTEN = 5             # mittlerer Wert der letzten 5 Messungen (rund 2,5 Sekunden)
NACHHALTEN_S = 10        # so lange bleibt «nass» nach der letzten nassen Messung stehen
VERALTET_S = 5           # so lange ohne neue Messwerte -> Zustand unbekannt
MIN_TROCKEN_MS = 0.1     # kürzer kann ein trockener Fühler nicht sein
EINMESSEN_S = 5          # so lange dauert das Einmessen
NEUSTART_S = 10          # so lange warten, wenn leck.py abbricht


class Fuehler:
    """Merkt sich die letzten Messwerte eines Fühlers und beurteilt sie."""

    def __init__(self):
        self.trocken_ms = None                 # Trockenwert, None = nicht eingemessen
        self.zustand = None
        self.ms = None
        self._letzte = deque(maxlen=GLAETTEN)
        self._nass_folge = 0
        self._nass_zuletzt = None

    def neu(self, nass, ms, jetzt):
        """Neue Messung auswerten."""
        self._letzte.append(ms)
        self.ms = statistics.median(self._letzte)
        self._nass_folge = self._nass_folge + 1 if nass >= NASS_AB else 0
        if self._nass_folge >= NASS_BESTAETIGT:
            self._nass_zuletzt = jetzt
        if self._nass_zuletzt is not None and jetzt - self._nass_zuletzt < NACHHALTEN_S:
            self.zustand = "nass"
        elif self.trocken_ms is None or len(self._letzte) < GLAETTEN:
            self.zustand = "trocken"
        else:
            # War es schon feucht, muss der Wert deutlich steigen, bevor wir
            # «trocken» sagen. Sonst wechselt die Anzeige an der Grenze hin und her.
            anteil = TROCKEN_ANTEIL if self.zustand in ("feucht", "nass") else FEUCHT_ANTEIL
            self.zustand = "feucht" if self.ms < self.trocken_ms * anteil else "trocken"


class Leckwaechter:
    def __init__(self, trocken=None):
        self.fuehler = {}                      # Name -> Fuehler
        self.trocken = trocken or {}          # gemerkte Trockenwerte
        self._zuletzt = 0.0                    # wann kamen zuletzt Messwerte?
        self._mitschrift = None                # beim Einmessen: Liste der Messwerte

    def verarbeiten(self, zeile, jetzt=None):
        """Eine JSON-Zeile von leck.py auswerten."""
        jetzt = time.monotonic() if jetzt is None else jetzt
        try:
            daten = json.loads(zeile)
            werte = {name: (int(w["nass"]), float(w["ms"])) for name, w in daten.items()}
        except (ValueError, KeyError, TypeError, AttributeError):
            return                             # unverständliche Zeile überspringen
        self._zuletzt = jetzt
        for name, (nass, ms) in werte.items():
            if name not in self.fuehler:
                self.fuehler[name] = Fuehler()
                self.fuehler[name].trocken_ms = self.trocken.get(name)
            f = self.fuehler[name]
            vorher = f.zustand
            f.neu(nass, ms, jetzt)
            if f.zustand != vorher:
                print(f"Lecksensor {name}: {f.zustand} "
                      f"({nass}/10 nass, {f.ms:.2f} ms)", flush=True)
        if self._mitschrift is not None:
            self._mitschrift.append(werte)

    def stand(self, jetzt=None):
        """Für die Bedienseite. "state" = der schlimmste Zustand aller Fühler."""
        jetzt = time.monotonic() if jetzt is None else jetzt
        if not self.fuehler or jetzt - self._zuletzt > VERALTET_S:
            # Fühler verstummt. War es zuletzt nass, bleibt der Alarm stehen:
            # Vielleicht hat gerade das Wasser ihn lahmgelegt.
            nass = [n for n, f in self.fuehler.items() if f.zustand == "nass"]
            if nass:
                return {"state": "nass", "where": nass, "calibrated": False, "probes": {}}
            return {"state": None, "where": [], "calibrated": False, "probes": {}}
        zustaende = {n: f.zustand for n, f in self.fuehler.items()}
        schlimmster = next(z for z in ("nass", "feucht", "trocken") if z in zustaende.values())
        return {
            "state": schlimmster,
            "where": [n for n, z in zustaende.items() if z == schlimmster and z != "trocken"],
            "calibrated": all(f.trocken_ms is not None for f in self.fuehler.values()),
            "probes": {n: {"state": f.zustand, "ms": round(f.ms, 2), "dry_ms": f.trocken_ms}
                       for n, f in self.fuehler.items()},
        }

    async def einmessen(self):
        """Trockenwerte neu bestimmen. Gibt sie zurück oder wirft einen Fehler."""
        if self._mitschrift is not None:
            raise RuntimeError("läuft schon")
        self._mitschrift = []
        try:
            await asyncio.sleep(EINMESSEN_S)
            messungen = self._mitschrift
        finally:
            self._mitschrift = None
        if len(messungen) < 3:
            raise RuntimeError("keine Messwerte")
        neu = {}
        for name in messungen[0]:
            if any(m[name][0] >= NASS_AB for m in messungen):
                raise RuntimeError(f"{name} nass")
            neu[name] = round(statistics.median(m[name][1] for m in messungen), 3)
            if neu[name] < MIN_TROCKEN_MS:
                raise RuntimeError(f"{name} zu feucht")
        self.trocken = neu
        for name, ms in neu.items():
            self.fuehler[name].trocken_ms = ms
        print(f"Lecksensor eingemessen: {neu}", flush=True)
        return neu

    async def laufen(self):
        """Startet leck.py und liest mit. Bricht es ab, später neu versuchen."""
        gemeldet = None
        while True:
            proc = None
            try:
                proc = await asyncio.create_subprocess_exec(
                    PYTHON, str(PROGRAMM),
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                async for zeile in proc.stdout:
                    self.verarbeiten(zeile)
                    gemeldet = None
                fehler = (await proc.stderr.read()).decode(errors="replace").strip()
                grund = fehler.splitlines()[-1] if fehler else "beendet"
            except OSError as err:             # z.B. /usr/bin/python3 fehlt
                grund = str(err)
            finally:
                if proc is not None and proc.returncode is None:
                    proc.terminate()           # Server hört auf: leck.py auch
                    await proc.wait()
            if grund != gemeldet:              # gleiche Meldung nicht ständig wiederholen
                print(f"Lecksensor aus: {grund}", flush=True)
                gemeldet = grund
            await asyncio.sleep(NEUSTART_S)
