"""Motorausgang mit eigenem Wächter.

Alle Motorwerte gehen durch diese Datei. Wozu? Das PWM-Board wiederholt den
letzten Wert, bis es einen neuen bekommt. Stürzt der Server ab oder hängt er,
liefen die Motoren sonst einfach weiter.

Der Wächter ist ein eigener «Thread» (läuft neben dem Webserver her). Zehnmal
pro Sekunde prüft er:
  1. Kam zu lange kein Fahrbefehl? -> Stopp. Das klappt auch, wenn der Webserver
     gerade klemmt, z.B. weil die SD-Karte nicht antwortet.
  2. Antwortet das Board nicht? -> immer wieder Stopp versuchen, bis es klappt.
  3. War das Board kurz ohne Strom? (Dann «schläft» es.) -> neu einrichten.
Dazu meldet er systemd «ich lebe noch». Bleibt das aus, beendet systemd den Server,
stoppt die Motoren mit motoren_stopp.py und startet neu (siehe rov.service).

Nicht abgedeckt: Friert der ganze Pi ein, kann keine Software mehr etwas tun.
"""
import os
import socket
import threading
import time

from pca9685 import PCA9685

TAKT_S = 0.1          # so oft schaut der Wächter nach
PRUEFEN_S = 1.0       # so oft: Schläft das Board? / Board suchen
HAENGER_S = 10.0      # so lange darf der Webserver klemmen, bevor systemd neu startet


def systemd(text):
    """Kurze Meldung an systemd (macht nichts, wenn der Server von Hand läuft)."""
    ziel = os.environ.get("NOTIFY_SOCKET")
    if not ziel:
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            s.connect("\0" + ziel[1:] if ziel.startswith("@") else ziel)
            s.send(text.encode())
    except OSError:
        pass


class Motoren:
    def __init__(self, kanaele, neutral_us, frist_s, bei_ausfall):
        """frist_s: so lange ohne Befehl -> Stopp.
        bei_ausfall: wird aufgerufen, wenn das Board ausfiel (Freigabe aufheben)."""
        self.kanaele, self.neutral_us, self.frist_s = kanaele, neutral_us, frist_s
        self.bei_ausfall = bei_ausfall
        self.board = None            # None = keines gefunden (Trockenmodus)
        self.stoerung = False        # True = Board war da, antwortet aber nicht
        self._lock = threading.RLock()   # nie zwei gleichzeitig am I2C-Bus
        self._befehl = 0.0           # wann kam der letzte Fahrbefehl?
        self._puls = time.monotonic()    # wann hat sich der Webserver zuletzt gemeldet?
        self._geprueft = 0.0
        self._gezeigt = {}           # Trockenmodus: letzter angezeigter Wert
        self._ende = threading.Event()
        self._thread = threading.Thread(target=self._wache, daemon=True)
        self._suchen()
        if self.board is None:
            print("Kein PCA9685 gefunden: Trockenmodus, Werte werden nur angezeigt", flush=True)

    def start(self):
        self.stopp()
        self._thread.start()

    def ende(self):
        self._ende.set()
        self._thread.join(2)
        self.stopp()

    def lebt(self):
        """Der Webserver meldet: Ich klemme nicht."""
        self._puls = time.monotonic()

    def setzen(self, werte):
        """Fahrbefehl ausgeben: {Kanal: µs}."""
        with self._lock:
            self._befehl = time.monotonic()
            self._schreiben(werte)

    def stopp(self):
        """Alle Motoren auf Stopp."""
        with self._lock:
            self._schreiben({k: self.neutral_us for k in self.kanaele})

    # --- intern ---------------------------------------------------------
    def _schreiben(self, werte):
        if self.board is None:
            for k, us in werte.items():
                if self._gezeigt.get(k) != us:
                    print(f"Kanal {k}: {us} µs", flush=True)
                    self._gezeigt[k] = us
            return
        if self.stoerung:
            return                   # zuerst muss der Wächter das Board zurückholen
        for k, us in werte.items():
            try:
                self.board.set_us(k, us)
            except OSError:
                try:
                    self.board.set_us(k, us)   # ein einzelner Aussetzer: gleich nochmals
                except OSError as err:
                    self._ausfall(err)
                    return

    def _ausfall(self, grund):
        if not self.stoerung:
            print(f"PWM-Board antwortet nicht: {grund}", flush=True)
        self.stoerung = True
        self.bei_ausfall()

    def _suchen(self):
        """Board suchen und einrichten. Danach steht jeder Motor auf Stopp."""
        try:
            neu = PCA9685()
            for k in self.kanaele:
                neu.set_us(k, self.neutral_us)
        except OSError:
            return
        if self.board is not None:
            self.board.close()
        self.board, self.stoerung = neu, False
        print("PCA9685 bereit, Motoren auf Stopp", flush=True)

    def _wache(self):
        while not self._ende.wait(TAKT_S):
            try:
                self._runde()
            except Exception as err:     # der Wächter darf nie aussteigen
                print(f"Motor-Wächter: {err!r}", flush=True)

    def _runde(self):
        jetzt = time.monotonic()
        with self._lock:
            pruefen = jetzt - self._geprueft > PRUEFEN_S
            if self.stoerung:
                self._suchen()
            elif pruefen and self.board is None:
                self._suchen()           # Board erst später eingesteckt?
                if self.board is not None:
                    self.bei_ausfall()   # nicht mit gehaltenem Stick loslaufen
            elif pruefen and not self._wach():
                self._ausfall("war ohne Strom oder ist nicht erreichbar")
                self._suchen()
            if pruefen:
                self._geprueft = jetzt
            if jetzt - self._befehl > self.frist_s:
                self.stopp()
        if jetzt - self._puls < HAENGER_S:
            systemd("WATCHDOG=1")

    def _wach(self):
        for _ in range(2):               # auch hier zählt ein einzelner Aussetzer nicht
            try:
                return self.board.wach()
            except OSError:
                pass
        return False
