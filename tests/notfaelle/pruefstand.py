"""Prüfstand: nachgebildetes PWM-Board, Server-Kopie und «iPads» für die Notfall-Tests."""
import asyncio
import json
import os
import pathlib
import shlex
import shutil
import signal
import socket
import sys
import tempfile
import threading
import time

import aiohttp

HIER = pathlib.Path(__file__).parent
OSC_HZ = 26_785_000          # gleicher Takt wie das echte Board


class Board:
    """Bildet das PCA9685 nach: Register, Schlafmodus, letzte Werte bleiben stehen."""

    def __init__(self, pfad):
        self.lock = threading.Lock()
        self.reg = [0] * 256
        self.verlauf = []        # (Zeit, Kanal, µs) bei jeder Änderung
        self.fehler = 0          # so viele der nächsten Zugriffe schlagen fehl
        self.tot = False         # True = Board antwortet gar nicht
        self.einschalten()
        self.srv = socket.socket(socket.AF_UNIX)
        self.srv.bind(pfad)
        self.srv.listen(10)
        threading.Thread(target=self._annehmen, daemon=True).start()

    def einschalten(self):
        """Zustand direkt nach dem Einschalten: Chip schläft, kein Signal."""
        with self.lock:
            self.reg = [0] * 256
            self.reg[0x00] = 0x11
            self.reg[0xFE] = 0x1E
            self.jetzt = {}
            self._merken()

    def _annehmen(self):
        while True:
            c, _ = self.srv.accept()
            threading.Thread(target=self._reden, args=(c,), daemon=True).start()

    def _reden(self, c):
        f = c.makefile("rw")
        try:
            for zeile in f:
                f.write(json.dumps(self._zugriff(json.loads(zeile))) + "\n")
                f.flush()
        except (OSError, ValueError):
            pass

    def _zugriff(self, was):
        with self.lock:
            if self.tot:
                return "fehler"
            if self.fehler:
                self.fehler -= 1
                return "fehler"
            if was[0] == "r":
                return self.reg[was[1]]
            _, reg, werte = was
            for i, w in enumerate(werte):
                # Ohne «Auto-Increment» landen alle Werte im selben Register
                r = reg + (i if self.reg[0] & 0x20 else 0)
                if r == 0xFE and not self.reg[0] & 0x10:
                    continue                      # Teiler nur im Schlaf schreibbar
                self.reg[r] = w & 0x7F if r == 0 else w
                if r == 0xFD:                     # «alle Kanäle» auf einmal
                    for k in range(16):
                        self.reg[9 + 4 * k] = w
            self._merken()
            return 0

    def _merken(self):
        """Pulsbreite je Kanal ausrechnen; 0 = kein Signal."""
        for k in range(4):
            r = 6 + 4 * k
            ticks = self.reg[r + 2] | (self.reg[r + 3] & 0x0F) << 8
            aus = self.reg[0] & 0x10 or self.reg[r + 3] & 0x10   # Chip schläft / Kanal aus
            us = 0 if aus else round(ticks * (self.reg[0xFE] + 1) * 1e6 / OSC_HZ)
            if self.jetzt.get(k) != us:
                self.jetzt[k] = us
                self.verlauf.append((time.monotonic(), k, us))

    def laeuft(self):
        """Kanäle, deren Motor gerade drehen würde (Stopp ist 1495–1500 µs)."""
        with self.lock:
            return {k: us for k, us in self.jetzt.items() if us and abs(us - 1500) > 12}

    def gelaufen_seit(self, t):
        with self.lock:
            return [(round(z - t, 2), k, us) for z, k, us in self.verlauf
                    if z >= t and us and abs(us - 1500) > 12]

    async def stillstand(self, max_s):
        """Wartet, bis alle Motoren stehen. Gibt die Sekunden zurück, None = lief weiter."""
        t = time.monotonic()
        while time.monotonic() - t < max_s:
            if not self.laeuft():
                return round(time.monotonic() - t, 2)
            await asyncio.sleep(0.01)
        return None


class Dienst:
    """Startet eine Kopie des Servers und spielt den «Hausmeister» systemd nach.

    Beachtet werden aus rov.service: RestartSec, WatchdogSec, ExecStopPost, Type.
    Echtes systemd läuft im Test-Container nicht."""

    def __init__(self, quelle, einstellungen=None):
        self.dir = pathlib.Path(tempfile.mkdtemp(prefix="rov-test-"))
        self.home = self.dir / "home"
        self.rov = self.home / "rov"
        shutil.copytree(quelle / "pi/rov", self.rov)
        shutil.copy(HIER / "ersatz/leck.py", self.rov / "leck.py")
        if einstellungen is not None:
            (self.rov / "settings.json").write_text(einstellungen)
        self.leck = self.dir / "leck"
        self.leck.write_text("trocken")
        bin_ = self.dir / "bin"
        bin_.mkdir()
        self.sudo_log = self.dir / "sudo.log"
        self._prog(bin_ / "sudo", 'if [ "$2" = "-l" ]; then for a in poweroff reboot; do '
                   'echo "(root) NOPASSWD: /usr/bin/systemctl $a"; done; '
                   f'else echo "$@" >> {self.sudo_log}; fi')
        self.vcgencmd = bin_ / "vcgencmd"
        self._prog(self.vcgencmd, "echo throttled=0x0")
        self.board = Board(str(self.dir / "board"))
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.unit = self._unit(quelle / "pi/systemd/rov.service")
        self.env = {**os.environ, "HOME": str(self.home), "PATH": f"{bin_}:{os.environ['PATH']}",
                    "PYTHONPATH": str(HIER / "ersatz"), "ROV_TEST_BOARD": str(self.dir / "board"),
                    "ROV_TEST_LECK": str(self.leck), "PYTHONDONTWRITEBYTECODE": "1"}
        self.starts = 0
        self.proc = None
        self.log = open(self.dir / "server.log", "w")
        self.clients = []

    @staticmethod
    def _prog(pfad, inhalt):
        pfad.write_text("#!/bin/sh\n" + inhalt + "\n")
        pfad.chmod(0o755)

    def _unit(self, pfad):
        u = {}
        for z in pfad.read_text().splitlines():
            if "=" in z and not z.startswith("#"):
                k, v = z.split("=", 1)
                u[k] = v.strip().replace("@HOME@/rov/venv/bin/python", sys.executable).replace("@HOME@", str(self.home))
        return u

    async def __aenter__(self):
        self.http = aiohttp.ClientSession()
        self.ende = False
        self.aufgabe = asyncio.create_task(self._hausmeister())
        await self.bereit()
        return self

    async def __aexit__(self, *_):
        self.ende = True
        for c in self.clients:
            await c.aus()
        if self.proc and self.proc.returncode is None:
            for sig in (signal.SIGCONT, signal.SIGKILL):
                self.proc.send_signal(sig)
        await self.aufgabe
        await self.http.close()

    async def bereit(self, max_s=15):
        t = time.monotonic()
        while time.monotonic() - t < max_s:
            try:
                async with self.http.get(f"http://127.0.0.1:{self.port}/files") as r:
                    if r.status == 200:
                        return round(time.monotonic() - t, 2)
            except aiohttp.ClientError:
                pass
            await asyncio.sleep(0.05)
        raise RuntimeError("Server startet nicht: " + (self.dir / "server.log").read_text()[-1500:])

    async def _hausmeister(self):
        waechter = float(self.unit.get("WatchdogSec", 0))
        while not self.ende:
            env = dict(self.env)
            ns = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            ns.setblocking(False)
            pfad = str(self.dir / f"notify{self.starts}")
            ns.bind(pfad)
            if waechter:
                env["NOTIFY_SOCKET"] = pfad
                env["WATCHDOG_USEC"] = str(int(waechter * 1e6))
            # -c statt «python server.py»: nur um den Port zu ändern
            start = ("import sys,runpy;from aiohttp import web;r=web.run_app;"
                     f"web.run_app=lambda a,**k:r(a,**{{**k,'port':{self.port}}});"
                     "sys.path.insert(0,'.');sys.argv=['server.py'];runpy.run_path('server.py',run_name='__main__')")
            self.proc = await asyncio.create_subprocess_exec(
                sys.executable, "-c", start, cwd=self.rov, env=env, stdout=self.log, stderr=self.log)
            self.starts += 1
            letzt, scharf = time.monotonic(), self.unit.get("Type") != "notify"
            while self.proc.returncode is None:
                try:
                    while True:
                        ns.recv(100)
                        letzt, scharf = time.monotonic(), True
                except BlockingIOError:
                    pass
                if waechter and scharf and not self.ende and time.monotonic() - letzt > waechter:
                    self.proc.kill()               # systemd: SIGABRT, danach SIGKILL
                    break
                await asyncio.sleep(0.02)
            await self.proc.wait()
            ns.close()
            if self.ende:
                return
            if "ExecStopPost" in self.unit:
                p = await asyncio.create_subprocess_exec(
                    *shlex.split(self.unit["ExecStopPost"].lstrip("-")), cwd=self.rov,
                    env=self.env, stdout=self.log, stderr=self.log)
                await p.wait()
            await asyncio.sleep(float(self.unit["RestartSec"]))

    async def ipad(self, **kw):
        c = Ipad(self, **kw)
        await c.an()
        self.clients.append(c)
        return c

    def text(self):
        self.log.flush()
        return (self.dir / "server.log").read_text()


class Ipad:
    """Schickt wie die Bedienseite 20-mal pro Sekunde Fahrbefehle."""

    def __init__(self, dienst, sim=False):
        self.d, self.sim = dienst, sim
        self.armed, self.surge, self.yaw, self.heave = False, 0.0, 0.0, 0.0
        self.pause = False            # True = Seite schläft, nichts wird gesendet
        self.tele, self.antworten, self.tele_zeit = {}, [], 0
        self.zu = False
        self.ws = None

    async def an(self):
        # autoping=False: ein totes iPad beantwortet auch keine Lebenszeichen
        self.ws = await self.d.http.ws_connect(f"http://127.0.0.1:{self.d.port}/ws", autoping=False)
        self.zu = False
        self.t1 = asyncio.create_task(self._senden())
        self.t2 = asyncio.create_task(self._lesen())

    async def _senden(self):
        try:
            while not self.ws.closed:
                if not self.pause:
                    a = self.armed
                    await self.ws.send_json({"m1": self.surge if a else 0, "surge": self.surge if a else 0,
                                             "yaw": self.yaw if a else 0, "heave": self.heave if a else 0,
                                             "armed": a, "sim": self.sim})
                    # wie app.js: Pi kennt den Simulations-Zustand nicht -> melden
                    if self.tele.get("sim", self.sim) != self.sim:
                        await self.ws.send_json({"sim": self.sim})
                await asyncio.sleep(0.05)
        except (aiohttp.ClientError, ConnectionError):
            pass

    async def _lesen(self):
        async for m in self.ws:
            if m.type == aiohttp.WSMsgType.PING and not self.pause:
                await self.ws.pong(m.data)
            if m.type == aiohttp.WSMsgType.TEXT:
                d = json.loads(m.data)
                if d["type"] == "telemetry":
                    self.tele, self.tele_zeit = d, time.monotonic()
                else:
                    self.antworten.append(d)
        self.zu = True

    async def sagen(self, **d):
        n = len(self.antworten)
        await self.ws.send_json(d)
        for _ in range(60):
            if len(self.antworten) > n:
                return self.antworten[-1]
            await asyncio.sleep(0.01)

    async def fahren(self, surge=0.8, heave=0.0, mode="rov", hold=None):
        """Aufbau einstellen, freigeben, Stick halten."""
        await asyncio.sleep(0.15)
        await self.sagen(drive={"mode": mode})
        await self.sagen(throttle="see")
        if hold is not None:
            await self.sagen(drive={"hold": hold})
        self.armed, self.surge, self.heave = True, surge, heave
        await asyncio.sleep(0.4)

    async def aus(self):
        for t in (self.t1, self.t2):
            t.cancel()
        try:
            await asyncio.wait_for(self.ws.close(), 1)
        except (asyncio.TimeoutError, aiohttp.ClientError, ConnectionError):
            pass

    async def abreissen(self):
        """Verbindung hart kappen (kein Abschied)."""
        self.t1.cancel()
        self.ws._response.connection.transport.abort()
