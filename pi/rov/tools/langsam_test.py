#!/usr/bin/env python3
"""Langsam-Test für einen Thruster: Wie langsam läuft er zuverlässig?

Wozu? «Tiefe halten» soll den ROV im Stillstand dauernd ganz leicht nach
unten drücken (gerechnet rund 70 g je Hub-Thruster). Das ist sehr wenig
Schub. Viele Motorregler laufen so langsam nicht sauber: Sie stehen still,
ruckeln oder setzen aus. Dieser Test findet heraus, was dein Thruster kann.

Was der Test misst (für vorwärts und rückwärts getrennt):
  1. Anlaufen:      Ab welchem Signal läuft er aus dem Stillstand sicher an?
  2. Weiterlaufen:  Wie weit kann man danach zurückdrehen, bevor er stehen bleibt?
  3. Dauerlauf:     Hält er einen kleinen Wert minutenlang ohne Aussetzer?
  4. Schub (optional): Was zeigt die Küchenwaage bei welchem Signal?

Alle Werte sind «Abstand vom Stopp» in Mikrosekunden (µs):
1500 µs = Stopp, 1500 + 40 = leicht vorwärts, 1500 - 40 = leicht rückwärts.

SICHERHEIT
  * Der Motor dreht nur, wenn du einen Testschritt mit einer Taste startest.
  * Leertaste, q oder Ctrl+C = sofort Stopp, jederzeit.
  * Bricht die SSH-Verbindung ab, setzt das Programm noch Stopp, bevor es endet.
  * Höchstens 200 µs vom Stopp (gleiche Grenze wie der Tischtest im Server).
  * Der Thruster muss die ganze Zeit unter Wasser sein.

  * Läuft der Steuer-Server (rov.service) noch, bricht der Test sofort ab,
    damit nicht zwei Programme gleichzeitig das Board steuern.
  * Grenze: Wird das Programm hart abgewürgt (kill -9) oder stürzt der Pi ab,
    behält das Board das letzte Signal und der Motor läuft weiter. Darum den
    Akku-Stecker immer in Griffweite haben.

AUFRUF (auf dem Pi, per SSH vom Mac aus)
  sudo systemctl stop rov                          # Steuer-Server anhalten (er nutzt das Board auch)
  ~/rov/venv/bin/python ~/rov/tools/langsam_test.py   # Test starten (Python mit smbus2)
  sudo systemctl start rov                         # danach Server wieder starten

PROTOKOLL
  Jeder Schritt landet in ~/rov-tests/langsam-test-<Datum>.csv (mit Excel/Numbers lesbar)
  und am Schluss als kurze Zusammenfassung im Terminal.
"""
import csv
import datetime
import os
import pathlib
import re
import select
import signal
import sys
import subprocess
import termios
import time
import tty

ROV = pathlib.Path(__file__).resolve().parent.parent   # ~/rov, dort liegen pca9685.py und server.py
sys.path.insert(0, str(ROV))
from pca9685 import PCA9685   # noqa: E402  (unser Treiber, wie im Server)

# Läuft der Steuer-Server noch? Dann nicht starten: Sonst steuern zwei
# Programme gleichzeitig das Board, und der Server setzt dauernd Stopp.
if subprocess.run(["systemctl", "is-active", "--quiet", "rov"]).returncode == 0:
    sys.exit("Der Steuer-Server läuft noch. Zuerst: sudo systemctl stop rov")

# Takt des Boards wie im Server (dort einmal nachgemessen, siehe tools/pwm_measure.py).
# Ohne diese Korrektur käme «Stopp» als 1395 statt 1500 µs an und der Motor
# würde sofort rückwärts laufen. Darum aus server.py lesen statt doppelt eintragen.
_m = re.search(r"^PCA_OSC_HZ\s*=\s*([\d_]+)", (ROV / "server.py").read_text(), re.M)
if not _m:
    sys.exit("PCA_OSC_HZ in server.py nicht gefunden – Test abgebrochen (Takt unbekannt).")
PCA_OSC_HZ = int(_m.group(1).replace("_", ""))

KANAL = 0          # Kanal auf dem PCA9685-Board (wie m1 im Server)
STOPP = 1500       # µs: Motor steht
GRENZE = 200       # µs: weiter weg vom Stopp geht dieser Test nie
SCHRITT = 5        # µs: kleinster sinnvoller Schritt (das Board löst etwa 5 µs auf)

# ---------------------------------------------------------------------------
# Motor setzen, immer mit Sicherheitsgrenze
# ---------------------------------------------------------------------------
pwm = PCA9685(osc_hz=PCA_OSC_HZ)
aktuell = 0        # aktueller Abstand vom Stopp in µs (mit Vorzeichen)


def setze(abstand):
    """Signal setzen. abstand > 0 = vorwärts, < 0 = rückwärts, 0 = Stopp."""
    global aktuell
    abstand = max(-GRENZE, min(GRENZE, int(abstand)))
    aktuell = abstand
    pwm.set_us(KANAL, STOPP + abstand)


def stopp():
    setze(0)


def beim_abbruch(signum, frame):
    """SSH weg, Fenster zu oder Ctrl+C: zuerst Stopp, dann beenden."""
    stopp()
    terminal_normal()
    print("\nAbgebrochen, Motor steht.")
    sys.exit(1)


# ---------------------------------------------------------------------------
# Tastatur: einzelne Tasten lesen, ohne Enter
# ---------------------------------------------------------------------------
_alt = termios.tcgetattr(sys.stdin)


def terminal_normal():
    termios.tcsetattr(sys.stdin, termios.TCSADRAIN, _alt)


def taste(warten=None):
    """Eine Taste lesen. warten = Sekunden (None = unbegrenzt). Gibt '' zurück, wenn keine kam."""
    tty.setcbreak(sys.stdin.fileno())
    try:
        bereit, _, _ = select.select([sys.stdin], [], [], warten)
        return sys.stdin.read(1).lower() if bereit else ""
    finally:
        terminal_normal()


class NotStopp(Exception):
    pass


def pruefe_notstopp(t):
    if t in (" ", "q"):
        stopp()
        raise NotStopp()


def warte(sekunden, text=""):
    """Wartet, zeigt einen Countdown und reagiert auf Not-Stopp. Gibt die gedrückte Taste zurück."""
    ende = time.time() + sekunden
    while True:
        rest = ende - time.time()
        if rest <= 0:
            return ""
        print(f"\r  {text} Signal {STOPP + aktuell} µs ({aktuell:+d}), noch {rest:4.1f} s   ", end="", flush=True)
        t = taste(min(0.2, rest))
        if t:
            pruefe_notstopp(t)
            return t


# ---------------------------------------------------------------------------
# Protokoll
# ---------------------------------------------------------------------------
stempel = datetime.datetime.now().strftime("%Y-%m-%d_%H%M")
# Nicht in ~/rov ablegen: das wird ins Repo übernommen
logordner = pathlib.Path.home() / "rov-tests"
logordner.mkdir(exist_ok=True)
logpfad = logordner / f"langsam-test-{stempel}.csv"
logdatei = open(logpfad, "w", newline="")
log = csv.writer(logdatei, delimiter=";")
log.writerow(["Zeit", "Test", "Richtung", "Abstand_us", "Signal_us", "Ergebnis"])
zusammenfassung = []


def protokoll(test, richtung, abstand, ergebnis):
    log.writerow([datetime.datetime.now().strftime("%H:%M:%S"), test, richtung,
                  abstand, STOPP + abstand, ergebnis])
    logdatei.flush()


def frage_richtung():
    print("  Richtung?  v = vorwärts   r = rückwärts   (Leertaste = zurück)")
    while True:
        t = taste()
        if t == "v":
            return "vorwärts", 1
        if t == "r":
            return "rückwärts", -1
        if t in (" ", "q"):
            raise NotStopp()


# ---------------------------------------------------------------------------
# Test 1: Anlaufen aus dem Stillstand
# ---------------------------------------------------------------------------
def test_anlaufen():
    print("\nTEST 1: ANLAUFEN")
    print("  Der Motor bekommt kurz ein kleines Signal, dann wieder Stopp.")
    print("  Du sagst jedes Mal, ob er sich gedreht hat. Das Signal wird Stufe für Stufe grösser.")
    name, vz = frage_richtung()
    print("  Taste drücken zum Starten ...")
    pruefe_notstopp(taste())
    abstand, ja_in_folge, erster = 10, 0, None
    while abstand <= GRENZE:
        setze(vz * abstand)
        warte(3, "läuft an?")
        stopp()
        print(f"\r  {STOPP + vz * abstand} µs ({vz * abstand:+d}): Hat er sich gedreht?  j = ja   n = nein            ")
        while True:
            t = taste()
            pruefe_notstopp(t)
            if t in ("j", "n"):
                break
        protokoll("Anlaufen", name, vz * abstand, "dreht" if t == "j" else "steht")
        if t == "j":
            ja_in_folge += 1
            erster = erster or abstand
            if ja_in_folge == 3:      # dreimal hintereinander angelaufen: sicher
                break
            print("  Gleiche Stufe nochmals zur Kontrolle ...")
        else:
            ja_in_folge = 0
            abstand += SCHRITT
        warte(2, "Pause (Stopp)")
    if ja_in_folge == 3:
        text = f"Anlaufen {name}: sicher ab {vz * abstand:+d} µs (Signal {STOPP + vz * abstand})"
    else:
        text = f"Anlaufen {name}: bis {vz * GRENZE:+d} µs nicht sicher angelaufen"
    print("  -> " + text)
    zusammenfassung.append(text)
    return abstand if ja_in_folge == 3 else None


# ---------------------------------------------------------------------------
# Test 2: Weiterlaufen (langsam zurückdrehen)
# ---------------------------------------------------------------------------
def test_weiterlaufen():
    print("\nTEST 2: WEITERLAUFEN")
    print("  Der Motor läuft an und wird alle 4 Sekunden etwas langsamer.")
    print("  Drück Enter, sobald er stehen bleibt, ruckelt oder unregelmässig wird.")
    name, vz = frage_richtung()
    start = zahl_fragen("  Startwert (Abstand vom Stopp, z. B. 60): ", 60)
    print("  Taste drücken zum Starten ...")
    pruefe_notstopp(taste())
    abstand, gefunden = start, None
    setze(vz * abstand)
    while abstand > 0:
        t = warte(4, "")
        if t in ("\n", "\r"):
            gefunden = abstand
            break
        abstand -= SCHRITT
        setze(vz * abstand)
    stopp()
    if gefunden:
        protokoll("Weiterlaufen", name, vz * gefunden, "stockt/steht")
        text = f"Weiterlaufen {name}: stockt bei {vz * gefunden:+d} µs, ruhig bis etwa {vz * (gefunden + SCHRITT):+d} µs"
    else:
        protokoll("Weiterlaufen", name, 0, "lief bis Stopp")
        text = f"Weiterlaufen {name}: lief ruhig bis fast zum Stopp"
    print("\n  -> " + text)
    zusammenfassung.append(text)


# ---------------------------------------------------------------------------
# Test 3: Dauerlauf
# ---------------------------------------------------------------------------
def test_dauerlauf():
    print("\nTEST 3: DAUERLAUF")
    print("  Der Motor läuft mehrere Minuten mit einem kleinen Wert.")
    print("  Drück Enter, wenn er ruckelt oder aussetzt (das wird mit der Zeit protokolliert).")
    name, vz = frage_richtung()
    abstand = zahl_fragen("  Wert (Abstand vom Stopp, z. B. kleinster ruhiger Wert + 10): ", 50)
    minuten = zahl_fragen("  Wie viele Minuten? (1 bis 5): ", 3)
    minuten = max(1, min(5, minuten))
    anlauf = zahl_fragen("  Kurz stärker anlaufen lassen? Wert für 1 s, 0 = nein: ", 0)
    print("  Taste drücken zum Starten ...")
    pruefe_notstopp(taste())
    beginn = time.time()
    if anlauf:
        setze(vz * anlauf)
        warte(1, "Anlauf")
    setze(vz * abstand)
    aussetzer = 0
    while time.time() - beginn < minuten * 60:
        t = warte(min(1, minuten * 60 - (time.time() - beginn)), "Dauerlauf")
        if t in ("\n", "\r"):
            aussetzer += 1
            sek = int(time.time() - beginn)
            protokoll("Dauerlauf", name, vz * abstand, f"Aussetzer nach {sek // 60}:{sek % 60:02d}")
            print(f"\n  Aussetzer nach {sek // 60}:{sek % 60:02d} notiert, läuft weiter ...")
    stopp()
    protokoll("Dauerlauf", name, vz * abstand, f"{minuten} min fertig, {aussetzer} Aussetzer")
    text = f"Dauerlauf {name} {vz * abstand:+d} µs, {minuten} min: {aussetzer} Aussetzer"
    print("\n  -> " + text)
    zusammenfassung.append(text)


# ---------------------------------------------------------------------------
# Test 4: Schub mit der Küchenwaage
# ---------------------------------------------------------------------------
def test_schub():
    print("\nTEST 4: SCHUB MIT DER KÜCHENWAAGE (grob)")
    print("  Waage bei stehendem Motor auf 0 stellen. Dann läuft der Motor je 6 Sekunden.")
    print("  Danach tippst du ein, was die Waage ungefähr zeigte (Gramm, Enter).")
    name, vz = frage_richtung()
    for abstand in (30, 40, 50, 60, 80, 100):
        print(f"\n  Nächste Stufe {vz * abstand:+d} µs. Taste = los, s = Test beenden")
        t = taste()
        pruefe_notstopp(t)
        if t == "s":
            break
        setze(vz * abstand)
        warte(6, "Waage ablesen")
        stopp()
        gramm = zahl_fragen("\n  Gramm auf der Waage (ohne Vorzeichen): ", 0)
        protokoll("Schub", name, vz * abstand, f"{gramm} g")
        zusammenfassung.append(f"Schub {name} {vz * abstand:+d} µs: etwa {gramm} g")


def zahl_fragen(frage, standard):
    """Zahl eintippen (mit Enter). Leer = Standardwert. Motor steht dabei."""
    terminal_normal()
    try:
        s = input(frage + f"[{standard}] ").strip()
        return abs(int(s)) if s else standard
    except ValueError:
        return standard


# ---------------------------------------------------------------------------
# Hauptmenü
# ---------------------------------------------------------------------------
def main():
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, beim_abbruch)
    stopp()
    print(__doc__.split("SICHERHEIT")[0].strip().splitlines()[0])
    print(f"Protokoll: {logpfad}")
    print(f"Takt des Boards: {PCA_OSC_HZ / 1e6:.3f} MHz (aus server.py)")
    print("Der Regler bekommt jetzt das Stopp-Signal. Erst jetzt den Akku einstecken (Regler piepst).")
    tests = {"1": test_anlaufen, "2": test_weiterlaufen, "3": test_dauerlauf, "4": test_schub}
    while True:
        print("\nMENÜ  1 = Anlaufen   2 = Weiterlaufen   3 = Dauerlauf   4 = Schub (Waage)   e = Ende")
        print("      Leertaste/q = Not-Stopp, jederzeit")
        t = taste()
        if t == "e":
            break
        if t in tests:
            try:
                tests[t]()
            except NotStopp:
                print("\n  NOT-STOPP: Motor steht. Zurück zum Menü.")
                protokoll("Not-Stopp", "", 0, "")
            finally:
                stopp()
    stopp()
    logdatei.close()
    print("\nZUSAMMENFASSUNG")
    for z in zusammenfassung:
        print("  " + z)
    print(f"\nProtokoll gespeichert: {logpfad}")
    print("Motor steht. Jetzt den Akku abziehen und danach: sudo systemctl start rov")


if __name__ == "__main__":
    try:
        main()
    finally:
        stopp()
        terminal_normal()
