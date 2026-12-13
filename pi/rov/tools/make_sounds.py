#!/usr/bin/env python3
"""Erzeugt die Töne der Bedienseite selbst – ohne fremde Tondateien.

Damit dürfen die Töne frei weitergegeben werden (z.B. in ein öffentliches Repo).
Alles wird rein rechnerisch gebaut: Sinus-Schwingungen, Rauschen, Abklingen, Echo.
Nur Python-Standardbibliothek, keine Zusatzpakete nötig.

Aufruf:
    python3 tools/make_sounds.py static/sounds

Ergebnis: sonar.m4a, shutter.m4a, rec_start.m4a, rec_stop.m4a im angegebenen Ordner.
Für .m4a braucht es «afconvert» (auf jedem Mac vorhanden). Fehlt es, bleiben die
.wav-Dateien liegen – Safari spielt die genauso ab (dann in app.js die Endung anpassen).
"""
import math
import pathlib
import random
import shutil
import struct
import subprocess
import sys
import wave

RATE = 44100            # Abtastrate: 44 100 Werte pro Sekunde (CD-Qualität)
random.seed(7)          # gleiches Rauschen bei jedem Lauf -> gleiche Dateien


def silence(seconds):
    return [0.0] * int(RATE * seconds)


def mix(base, add, at=0.0, gain=1.0):
    """«add» ab Sekunde «at» in «base» hineinmischen (verlängert base bei Bedarf)."""
    start = int(at * RATE)
    if len(base) < start + len(add):
        base.extend([0.0] * (start + len(add) - len(base)))
    for i, v in enumerate(add):
        base[start + i] += v * gain
    return base


def tone(freq_start, freq_end, seconds, attack=0.005, decay=None, vol=1.0):
    """Sinuston, der von freq_start nach freq_end gleitet.
    attack = Einblendzeit, decay = Abklingzeit (None: am Ende kurz ausblenden)."""
    n = int(RATE * seconds)
    out, phase = [], 0.0
    for i in range(n):
        t = i / RATE
        f = freq_start * (freq_end / freq_start) ** (i / n)   # gleichmässig (logarithmisch) gleiten
        phase += 2 * math.pi * f / RATE
        env = min(1.0, t / attack) if attack else 1.0          # sanft einblenden
        if decay:
            env *= math.exp(-t / decay)                         # abklingen
        else:
            env *= min(1.0, (seconds - t) / 0.01)               # kurz ausblenden
        out.append(math.sin(phase) * env * vol)
    return out


def noise_burst(seconds, cutoff_lo, cutoff_hi, vol=1.0, curve=3.0):
    """Kurzes Rauschen, auf ein Frequenzband gefiltert, schnell abklingend (= «Klack»)."""
    n = int(RATE * seconds)
    # Einfacher Bandpass aus zwei Tiefpässen erster Ordnung (Hochpass = Signal - Tiefpass)
    a_lo = math.exp(-2 * math.pi * cutoff_lo / RATE)
    a_hi = math.exp(-2 * math.pi * cutoff_hi / RATE)
    lp_lo = lp_hi = 0.0
    out = []
    for i in range(n):
        x = random.uniform(-1, 1)
        lp_hi = (1 - a_hi) * x + a_hi * lp_hi        # alles über cutoff_hi weg
        lp_lo = (1 - a_lo) * lp_hi + a_lo * lp_lo    # davon alles unter cutoff_lo abziehen
        band = lp_hi - lp_lo
        env = (1 - i / n) ** curve
        out.append(band * env * vol)
    return out


def echo(signal, delay, feedback, repeats):
    """Echo wie in einem grossen Raum / unter Wasser: leisere, verzögerte Kopien."""
    out = list(signal)
    for k in range(1, repeats + 1):
        mix(out, signal, at=delay * k, gain=feedback ** k)
    return out


def normalize(signal, peak=0.8):
    m = max(abs(v) for v in signal) or 1.0
    return [v / m * peak for v in signal]


def write_wav(path, signal):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)                      # 16 Bit
        w.setframerate(RATE)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, v)) * 32767)) for v in signal))


# ----- die vier Töne --------------------------------------------------------

def make_sonar():
    """U-Boot-Sonar: heller, reiner Ping mit langem Nachklingen und Echos."""
    ping = tone(1250, 1180, 1.6, attack=0.004, decay=0.35, vol=1.0)
    ping = mix(ping, tone(2500, 2360, 0.8, attack=0.004, decay=0.12, vol=0.15))   # leiser Oberton für «Metall»
    return normalize(echo(ping, delay=0.42, feedback=0.35, repeats=3) + silence(0.2), 0.7)


def make_shutter():
    """Kamera-Auslöser: zwei mechanische Klacke (Verschluss auf, Verschluss zu)."""
    def clack(strength):
        c = noise_burst(0.012, 3000, 9000, vol=1.0 * strength, curve=2)          # helles Knacken
        mix(c, noise_burst(0.045, 800, 3000, vol=0.9 * strength, curve=3))       # Verschluss-Klick
        mix(c, tone(160, 90, 0.07, attack=0.001, decay=0.02, vol=0.5 * strength))  # dumpfer Stoss
        return c
    s = silence(0.01)
    mix(s, clack(1.0), at=0.0)
    mix(s, clack(0.75), at=0.085)
    return normalize(s + silence(0.1), 0.85)


def make_rec_start():
    """Aufnahme-Start: zwei kurze, aufsteigende «Blips»."""
    s = []
    mix(s, tone(700, 1050, 0.09, attack=0.004, vol=1.0), at=0.0)
    mix(s, tone(1050, 1400, 0.11, attack=0.004, vol=1.0), at=0.12)
    return normalize(s + silence(0.1), 0.6)


def make_rec_stop():
    """Aufnahme-Stopp: ein absteigender, etwas längerer Ton."""
    s = tone(1300, 650, 0.28, attack=0.004, decay=0.25, vol=1.0)
    return normalize(s + silence(0.1), 0.6)


SOUNDS = {"sonar": make_sonar, "shutter": make_shutter,
          "rec_start": make_rec_start, "rec_stop": make_rec_stop}


def main():
    out_dir = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "static/sounds")
    out_dir.mkdir(parents=True, exist_ok=True)
    have_afconvert = shutil.which("afconvert") is not None
    for name, make in SOUNDS.items():
        wav = out_dir / f"{name}.wav"
        write_wav(wav, make())
        if have_afconvert:
            m4a = out_dir / f"{name}.m4a"
            subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "128000", str(wav), str(m4a)], check=True)
            wav.unlink()
            print(f"{m4a}")
        else:
            print(f"{wav}  (afconvert fehlt: WAV behalten)")


if __name__ == "__main__":
    main()
