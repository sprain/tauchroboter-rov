#!/usr/bin/env python3
"""Lecksensor: misst laufend, ob Wasser im Rohr ist. Selbst gebaut, ohne Bauteile.

Der Fühler: zwei Kabel, deren blanke Enden 2 mm auseinander am Rohrboden liegen.
Eines steckt an einem GPIO-Stift, das andere an Masse (GND). Es gibt zwei Fühler:
  vorne    Pin 13 (GPIO27) und Pin 14 (GND)
  hinten   Pin 18 (GPIO24) und Pin 20 (GND)     (darf auch fehlen)
Welches Kabel eines Fühlers wohin kommt, ist egal.

Gemessen wird auf zwei Arten:
  nass     Der Pi zieht den Draht über einen eingebauten Widerstand (rund
           47 000 Ohm) auf 3.3 Volt. Steht Wasser zwischen den Drähten, zieht es
           ihn wieder nach unten. Das ist die sichere Messung für den Alarm.
  feucht   Der Pi lädt den Draht kurz auf, lässt ihn los und stoppt, wie viele
           Millisekunden die Ladung hält. Schon ein feuchtes Tuch lässt sie
           schneller abfliessen. Dafür muss man den Trockenwert kennen
           (Einstellungen > Allgemein > LECKSENSOR > EINMESSEN).

Warum ein eigenes Programm? Es läuft neben server.py, damit das genaue Stoppen
der Zeit nie die Motorsteuerung aufhält. server.py startet es selbst und liest
seine Ausgabe: zweimal pro Sekunde eine Zeile JSON, z.B.
  {"vorne": {"nass": 0, "ms": 1.23}, "hinten": {"nass": 0, "ms": 5.0}}
  nass = wie viele von 10 Proben nass waren, ms = Haltezeit (5.0 = 5 ms oder mehr)

Zum Ausprobieren von Hand:  python3 ~/rov/leck.py   (vorher: sudo systemctl stop rov)
Braucht lgpio. Das ist beim Raspberry Pi OS dabei, aber nicht im venv. Darum
läuft es mit dem System-python3.
"""
import json
import statistics
import sys
import time

import lgpio

FUEHLER = {"vorne": 27, "hinten": 24}   # Name -> GPIO-Nummer (nicht Pin-Nummer!)
PROBEN = 10            # Proben pro Messung
MAX_MS = 5.0           # länger messen wir die Haltezeit nicht
PAUSE_S = 0.35         # Pause zwischen zwei Durchgängen
LOSGELASSEN = 128      # lgpio-Wert für «kein Widerstand» (LG_SET_PULL_NONE)


def umschalten(chip, gpio, widerstand):
    """Pin als Eingang einstellen: nach oben, nach unten oder losgelassen."""
    lgpio.gpio_free(chip, gpio)
    lgpio.gpio_claim_input(chip, gpio, widerstand)


def nasse_proben(chip, gpio):
    """Wie viele von 10 Proben sind nass?"""
    umschalten(chip, gpio, lgpio.SET_PULL_UP)
    time.sleep(0.005)                          # warten, bis die Spannung steht
    nass = 0
    for _ in range(PROBEN):
        nass += lgpio.gpio_read(chip, gpio) == 0
        time.sleep(0.001)
    return nass


def haltezeit(chip, gpio):
    """Wie viele Millisekunden hält der Draht seine Ladung? (mittlerer Wert)"""
    zeiten = []
    for _ in range(PROBEN):
        umschalten(chip, gpio, lgpio.SET_PULL_UP)    # Draht aufladen
        time.sleep(0.001)
        umschalten(chip, gpio, LOSGELASSEN)          # loslassen, Stoppuhr starten
        start = time.perf_counter()
        ms = 0.0
        while ms < MAX_MS and lgpio.gpio_read(chip, gpio) == 1:
            ms = (time.perf_counter() - start) * 1000
        zeiten.append(min(ms, MAX_MS))
    return statistics.median(zeiten)


def messen(chip, gpio):
    werte = {"nass": nasse_proben(chip, gpio), "ms": round(haltezeit(chip, gpio), 3)}
    # In der Pause 0 Volt auf beiden Drähten, sonst rosten sie im Wasser weg.
    umschalten(chip, gpio, lgpio.SET_PULL_DOWN)
    return werte


def main():
    chip = lgpio.gpiochip_open(0)
    try:
        for gpio in FUEHLER.values():
            lgpio.gpio_claim_input(chip, gpio, lgpio.SET_PULL_DOWN)
    except lgpio.error as fehler:
        lgpio.gpiochip_close(chip)
        sys.exit(f"Lecksensor: GPIO ist von einem anderen Programm belegt ({fehler})")
    try:
        while True:
            print(json.dumps({name: messen(chip, gpio) for name, gpio in FUEHLER.items()}),
                  flush=True)
            time.sleep(PAUSE_S)
    except (KeyboardInterrupt, BrokenPipeError):
        pass                                   # beendet, oder server.py ist weg
    finally:
        lgpio.gpiochip_close(chip)             # gibt alle Pins wieder frei


if __name__ == "__main__":
    main()
