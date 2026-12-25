"""Mischer: rechnet die Fahrbefehle vom iPad in Pulsbreiten für die Thruster um.

Zwei Aufbauten (umschaltbar in der Bedienseite, nur bei gesperrtem Antrieb):

  «tisch»  1 Thruster an Kanal 0. Er macht genau, was der linke Stick vor/zurück
           sagt (wie beim ersten Tischtest). Keine Mischregeln, kein «Tiefe halten».
           Die anderen Kanäle bekommen immer «Stopp».

  «rov»    4 Thruster, wie in der Skizze «Thruster-Anordnung»:
             H1, H2  horizontal: vorwärts, rückwärts, drehen
             V1, V2  vertikal:   auf, ab
           Die Regeln stammen aus dem 3D-Simulator (physics.js, S.step):
             1. Tauchen hat Vorrang vor Fahren: je mehr auf/ab, desto weniger
                vorwärts (sonst reicht der Strom nicht und das ROV nickt).
             2. Rückwärts dreht ein Propeller nie stärker als bei «See» (±350 µs),
                auch wenn die Drosselung auf «Voll» steht.
             3. Auf und ab mit etwas Vorwärts: Die Schub-Thruster sitzen über dem
                Schwerpunkt und drücken beim Auftauchen die Nase hinunter. Darum
                beim Aufsteigen 22 %, beim Abtauchen 12 % vorwärts dazu – aber nur,
                solange der Fahr-Stick losgelassen ist.
             4. «Tiefe halten» (ohne Sensor): Ist der Stick für auf/ab losgelassen,
                drücken V1 und V2 mit einem festen, einstellbaren Wert nach unten
                (das ROV ist leicht positiv, es würde sonst langsam aufsteigen).
                Je schneller das ROV fährt, desto schwächer wird dieser Druck: bei
                voller Fahrt hebt er nur die Nase und hält die Tiefe trotzdem nicht.

Richtung: Welcher Thruster bei «+» nach vorne bzw. oben drückt, zeigt erst der
Aufbau (CW/CCW-Propeller, Einbaulage). Darum hat jeder Thruster eine Richtung
+1 oder -1, einstellbar in der Bedienseite. Ebenso «Drehen umkehren», falls H1
und H2 links/rechts vertauscht montiert sind.

Diese Datei braucht kein Board und keinen Webserver: Sie lässt sich auf jedem
Rechner testen (python3 mixer.py rechnet ein paar Beispiele vor).
"""

NEUTRAL_US = 1500        # Stopp
REVERSE_MAX_US = 350     # Regel 2: rückwärts höchstens «See»
YAW_GAIN = 0.5           # Drehen: halbe Kraft gegenläufig (Simulator: yawGain 50 %)
LEAN_UP = 0.22           # Regel 3: Vorwärts-Anteil beim Aufsteigen
LEAN_DOWN = 0.12         #          und beim Abtauchen
HOLD_US_CHOICES = (40, 50, 60, 70, 80)   # Regel 4: wählbarer Druck nach unten (µs)
                         # Langsam-Test 25.12.2026: zuverlässig erst ab +40 vorwärts und -30
                         # rückwärts (darunter stockt er im Lauf). Da «unten» je nach Einbau
                         # vorwärts oder rückwärts drehen kann, beginnt die Auswahl bei 40.
                         # Hersteller-Tabelle: für den nötigen Druck etwa 40–70 µs.

# Kleinster Druck, bei dem der Thruster zuverlässig weiterläuft (Langsam-Test
# 25.12.2026, aus Sicht des Propellers): darunter stockt er. Gilt nur für den
# automatischen Druck von «Tiefe halten», nicht für die Sticks.
HOLD_MIN_US = {"vor": 40, "rueck": 30}
HOLD_HYST_US = 5         # Abstand zwischen Aus- und Wiedereinschalten (gegen Flattern)

# Kanäle auf dem PCA9685. Kanal 0 ist auch der eine Thruster im Tischaufbau.
THRUSTERS = {"H1": 0, "H2": 1, "V1": 2, "V2": 3}
CHANNELS = sorted(THRUSTERS.values())


def clamp(x, lo, hi):
    return max(lo, min(hi, x))


def mix_tisch(surge, step):
    """Tischaufbau: nur Kanal 0, direkt vom Stick. Gibt {Kanal: µs} zurück."""
    out = {ch: NEUTRAL_US for ch in CHANNELS}
    out[THRUSTERS["H1"]] = int(NEUTRAL_US + clamp(surge, -1, 1) * step)
    return out


def hold_gate(vs, full_us, gate):
    """Druck von «Tiefe halten» unter der Laufgrenze auf Stopp setzen, mit Abstand.

    vs:      {"V1": µs, "V2": µs} gewünschter Druck (mit Vorzeichen, aus Propellersicht)
    full_us: Druck ohne Abschwächung durch Fahrt (Betrag), z.B. 40
    gate:    {"on": True/False} – läuft der Druck gerade? Bleibt zwischen den Aufrufen
             erhalten; leer = gerade erst eingeschaltet.
    Beide senkrechten Thruster schalten GEMEINSAM: Liefe nur einer (vorne oder
    hinten), würde das ROV nicken und das Bild kippen.
    Ausschalten, sobald einer unter seine Grenze fällt. Wieder einschalten erst ab
    Grenze + HOLD_HYST_US, höchstens aber beim vollen Druck (sonst käme er bei
    eingestellten 40 nie wieder). So schaltet er an der Grenze nicht ständig hin und her.
    """
    def ok(extra):
        return all(abs(us) >= min(HOLD_MIN_US["vor" if us > 0 else "rueck"] + extra, full_us)
                   if extra else abs(us) >= HOLD_MIN_US["vor" if us > 0 else "rueck"]
                   for us in vs.values())
    on = gate.get("on")
    on = ok(0) if (on is None or on) else ok(HOLD_HYST_US)
    gate["on"] = on
    return vs if on else {k: 0.0 for k in vs}


def mix_rov(surge, yaw, heave, step, dirs, yaw_dir=1, hold_us=0, voll=False, gate=None):
    """ROV-Aufbau mit 4 Thrustern. Gibt {Kanal: µs} zurück.

    surge, yaw, heave: Stickwerte -1..+1 (vor, rechts drehen, auf)
    step:     Drosselung in µs (200 / 350 / 500)
    dirs:     {"H1": 1, "H2": -1, …} Richtung je Thruster
    yaw_dir:  -1 = Drehen umkehren
    hold_us:  Druck nach unten für «Tiefe halten» in µs, 0 = aus.
              Ob er gilt (Antrieb scharf, Schalter an), entscheidet server.py.
    voll:     Drosselung «Voll»? (dann darf Fahren bei Tauchen etwas mehr behalten)
    gate:     Merkzettel für hold_gate() (dict, vom Aufrufer aufbewahrt)
    """
    if gate is None:
        gate = {}
    surge, yaw, heave = clamp(surge, -1, 1), clamp(yaw, -1, 1), clamp(heave, -1, 1)
    stick_heave = heave

    # Schub wächst stärker als der Stickweg: kleine Ausschläge fürs Tauchen anheben
    heave = (1 if heave >= 0 else -1) * abs(heave) ** 0.65
    h1 = abs(heave)

    # Regel 1: Tauchen vor Fahren
    surge = clamp(surge, -(1 - 0.85 * h1), 1 - (0.7 if voll else 0.6) * h1)

    # Regel 3: Auf und ab mit etwas Vorwärts, nur bei losgelassenem Fahr-Stick
    lean = (LEAN_UP if heave > 0 else LEAN_DOWN) * h1 * (1 - min(1, 3 * abs(surge)))
    surge = clamp(surge + lean, -1, 1)

    # Drehen: links und rechts gegenläufig, danach so skalieren, dass keiner über 1 geht
    yw = yaw * YAW_GAIN * yaw_dir
    left, right = surge + yw, surge - yw
    n = max(1, abs(left), abs(right))
    left, right = left / n, right / n

    # Vertikal: Stick, oder Regel 4 (Tiefe halten) bei losgelassenem Stick
    off = {"H1": left * step, "H2": right * step}
    holding = bool(hold_us) and abs(stick_heave) < 0.01
    if holding:
        still = 1 - min(1, abs(surge)) ** 2     # bei Fahrt schwächer
        off["V1"] = off["V2"] = -hold_us * still   # minus = nach unten
    else:
        off["V1"] = off["V2"] = heave * step
        gate.clear()                             # nächstes Halten beginnt frisch

    # Einbaurichtung, danach (nur beim Halten) die Laufgrenze prüfen
    phys = {name: off[name] * dirs.get(name, 1) for name in THRUSTERS}
    if holding:
        phys.update(hold_gate({k: phys[k] for k in ("V1", "V2")}, hold_us, gate))
    out = {}
    for name, ch in THRUSTERS.items():
        us = phys[name]
        # Regel 2: rückwärts (aus Sicht des Propellers) höchstens «See»
        us = clamp(us, -min(step, REVERSE_MAX_US), step)
        out[ch] = int(round(NEUTRAL_US + us))
    return out


if __name__ == "__main__":
    # Ein paar Beispiele zum Nachvollziehen (Drosselung «See», alle Richtungen +1)
    d = {k: 1 for k in THRUSTERS}
    for text, args in [
        ("Stopp", (0, 0, 0)),
        ("Vollgas vorwärts", (1, 0, 0)),
        ("Voll rückwärts", (-1, 0, 0)),
        ("Nur auftauchen", (0, 0, 1)),
        ("Vorwärts + auftauchen", (1, 0, 1)),
        ("Rechts drehen", (0, 1, 0)),
    ]:
        print(f"{text:24}", mix_rov(*args, step=350, dirs=d))
    print(f"{'Tiefe halten 40, still':24}", mix_rov(0, 0, 0, 350, d, hold_us=40))
    print(f"{'Tiefe halten 40, halb':24}", mix_rov(0.5, 0, 0, 350, d, hold_us=40))
    # Abschwächung bei Fahrt: Schub langsam hoch und wieder runter, Druck 50
    g = {}
    for s in (0, .2, .4, .45, .5, .45, .4, .3, .1, 0):
        print(f"{'Tiefe halten 50, Schub ' + str(s):24}", mix_rov(s, 0, 0, 350, d, hold_us=50, gate=g)[2])
