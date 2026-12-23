#!/usr/bin/env python3
"""Misst ein Servo-Signal (Pulsbreite und Periode) an einem GPIO-Pin.
Nur lesen, sendet nichts.

Wozu? Das blaue PWM-Board (PCA9685) hat einen eingebauten Taktgeber, der je
nach Exemplar ein paar Prozent zu schnell oder zu langsam läuft. Dann kommt
«Stopp» (1500 µs) beim Motorregler falsch an und der Motor dreht von selbst.
Mit diesem Programm misst der Pi das Signal selbst nach.

So geht's (Akku vom Motor abziehen, Thruster-Stecker von Kanal 0 abziehen):
  1. Jumperkabel vom gelben PWM-Stift von Kanal 0 auf Pin 11 des Pi (GPIO17).
  2. Auf dem Pi:  python3 ~/rov/tools/pwm_measure.py 17 4
     Ausgabe z.B.: «Puls: 1395.3 us  Periode: 18656.4 us»
  3. Richtigen Takt ausrechnen:  4096 * 122 / (Periode in Sekunden)
     (122 gilt, solange in server.py noch 25 MHz eingetragen sind)
     und in server.py bei PCA_OSC_HZ eintragen, Dienst neu starten,
     nochmals messen: Puls ~1500 us, Frequenz ~50 Hz.
Der Wert gehört zu genau einem Board. Neues Board -> neu messen.

Aufruf: python3 pwm_measure.py [gpio] [sekunden]   (Standard: 17, 4)
Braucht lgpio (bei Raspberry Pi OS dabei) und läuft mit dem System-python3.
"""
import sys, time, statistics, lgpio

GPIO = int(sys.argv[1]) if len(sys.argv) > 1 else 17
SECS = float(sys.argv[2]) if len(sys.argv) > 2 else 4
h = lgpio.gpiochip_open(0)
lgpio.gpio_claim_alert(h, GPIO, lgpio.BOTH_EDGES)
rises, highs, last_rise = [], [], None

def cb(chip, gpio, level, tick):   # tick in Nanosekunden (vom Kernel gestempelt)
    global last_rise
    if level == 1:
        if last_rise is not None: rises.append((tick - last_rise) / 1000)
        last_rise = tick
    elif level == 0 and last_rise is not None:
        highs.append((tick - last_rise) / 1000)

c = lgpio.callback(h, GPIO, lgpio.BOTH_EDGES, cb)
time.sleep(SECS)
c.cancel(); lgpio.gpiochip_close(h)
if not highs:
    print("KEIN SIGNAL"); sys.exit(1)
per, hi = statistics.median(rises), statistics.median(highs)
print(f"Pulse: {len(highs)}  Puls: {hi:.1f} us  Periode: {per:.1f} us  Frequenz: {1e6/per:.2f} Hz")
