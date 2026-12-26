#!/usr/bin/env python3
"""Notfälle der Steuerung durchspielen, ohne Pi und ohne Motor.

Aufruf (im Ordner des Repos):
  python3 tests/notfaelle/notfaelle.py              alle Fälle
  python3 tests/notfaelle/notfaelle.py absturz sim  nur Fälle mit diesen Wörtern
  … --quelle ../anderer-stand                       einen anderen Stand prüfen

Braucht aiohttp (siehe pi/rov/requirements.txt). Jeder Fall startet eine eigene
Kopie des Servers mit einem nachgebildeten PWM-Board. Bewertet wird, was das Board
ausgeben würde, nicht, was der Server zu tun glaubt.
"""
import argparse
import asyncio
import json
import os
import pathlib
import random
import signal
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from pruefstand import Dienst   # noqa: E402

FAELLE = []


def fall(titel, einstellungen=None):
    def deko(f):
        FAELLE.append((f.__name__, titel, einstellungen, f))
        return f
    return deko


def s(x):
    return "läuft weiter" if x is None else f"Stopp nach {x:.2f} s"


# --- Verbindung -------------------------------------------------------------
@fall("Seite geschlossen oder neu geladen, Stick gehalten")
async def verbindung_seite_zu(d):
    p = await d.ipad(); await p.fahren()
    assert d.board.laeuft(), "Motor lief gar nicht"
    asyncio.create_task(p.aus())
    x = await d.board.stillstand(3)
    return x is not None and x < 0.7, s(x)


@fall("Kabel/WLAN reisst ab (iPad verstummt, keine Abmeldung)")
async def verbindung_reisst_ab(d):
    p = await d.ipad(); await p.fahren()
    p.pause = True
    x = await d.board.stillstand(3)
    return x is not None and x < 0.8, s(x)


@fall("Verbindung hart gekappt")
async def verbindung_gekappt(d):
    p = await d.ipad(); await p.fahren()
    await p.abreissen()
    x = await d.board.stillstand(3)
    return x is not None and x < 0.8, s(x)


@fall("«Tiefe halten» drückt, Verbindung reisst ab")
async def verbindung_tiefe_halten(d):
    p = await d.ipad(); await p.fahren(surge=0, hold=True)
    vorher = d.board.laeuft()
    p.pause = True
    x = await d.board.stillstand(3)
    return bool(vorher) and x is not None and x < 0.8, f"vorher {vorher}, {s(x)}"


@fall("Seite offen, aber ohne Eingabe: nur Pings, keine Fahrbefehle")
async def verbindung_nur_ping(d):
    p = await d.ipad(); await p.fahren()
    p.pause = True
    for _ in range(4):
        await p.ws.send_json({"ping": 1}); await asyncio.sleep(0.2)
    x = d.board.laeuft()
    return not x, "steht" if not x else f"läuft {x}"


# --- Zwei Geräte ------------------------------------------------------------
@fall("Zweites Gerät ist nur offen (gesperrt), erstes fährt")
async def zwei_geraete_ruhig(d):
    a = await d.ipad(); await a.fahren()
    t = time.monotonic(); await d.ipad(); await asyncio.sleep(2)
    with d.board.lock:
        n = sum(1 for z, k, us in d.board.verlauf if z > t and k == 0 and abs(us - 1500) < 13)
    return n <= 1, f"Motor in 2 s {n}-mal auf Stopp gerissen"


@fall("Zwei Geräte fahren gleichzeitig, entgegengesetzt")
async def zwei_geraete_gegeneinander(d):
    a = await d.ipad(); await a.fahren(0.8)
    b = await d.ipad(); await asyncio.sleep(0.3)
    t = time.monotonic(); b.armed, b.surge = True, -0.8; await asyncio.sleep(2)
    with d.board.lock:
        n = sum(1 for z, k, us in d.board.verlauf if z > t and k == 0)
    return n <= 1, f"Drehrichtung/Wert in 2 s {n}-mal gewechselt"


@fall("Fahrendes Gerät fällt aus, zweites ist offen")
async def zwei_geraete_ausfall(d):
    a = await d.ipad(); await a.fahren(); b = await d.ipad()
    a.pause = True
    x = await d.board.stillstand(3)
    await asyncio.sleep(0.7)
    b.armed, b.surge = True, 0.5; await asyncio.sleep(0.4)
    return x is not None and x < 0.8 and bool(d.board.laeuft()), f"{s(x)}, zweites kann übernehmen: {bool(d.board.laeuft())}"


@fall("Zweites Gerät startet den Pi neu, während das erste fährt")
async def zwei_geraete_neustart(d):
    a = await d.ipad(); await a.fahren(); b = await d.ipad()
    await b.sagen(reboot=True); await asyncio.sleep(1.5)
    n = d.sudo_log.exists()
    return not n, "Pi würde neu starten" if n else "abgelehnt"


# --- Simulation -------------------------------------------------------------
@fall("Simulation an: alles durchprobieren (Fahren, Halten, ROV, Voll)")
async def sim_alles(d):
    p = await d.ipad(sim=True); await p.ws.send_json({"sim": True}); t = time.monotonic()
    await p.fahren(hold=True, heave=1); await p.sagen(throttle="voll")
    p.yaw = 1; await asyncio.sleep(0.5); p.surge = p.heave = p.yaw = 0; await asyncio.sleep(0.5)
    g = d.board.gelaufen_seit(t)
    return not g, f"{len(g)} Motorsignale"


@fall("Simulation ausgeschaltet mit gehaltenem Stick")
async def sim_aus_stick(d):
    p = await d.ipad(sim=True); await p.fahren(); t = time.monotonic()
    p.sim = False; await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t)
    p.armed = False; await asyncio.sleep(.2); p.armed = True; await asyncio.sleep(.3)
    return not g and bool(d.board.laeuft()), f"{len(g)} Motorsignale, nach neuem Freigeben fahrbar: {bool(d.board.laeuft())}"


@fall("Server-Neustart während der Simulation")
async def sim_neustart(d):
    p = await d.ipad(sim=True); await p.fahren(); t = time.monotonic()
    d.proc.kill(); await asyncio.sleep(0.3); await d.bereit()
    q = await d.ipad(sim=True); q.armed, q.surge = True, 1; await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t)
    return not g, f"{len(g)} Motorsignale"


@fall("Simulation auf Gerät A, Gerät B gibt frei und fährt")
async def sim_zweites_geraet(d):
    a = await d.ipad(sim=True); await a.fahren(0.8); b = await d.ipad(); await asyncio.sleep(0.5)
    t = time.monotonic(); b.armed, b.surge = True, 0.8; await asyncio.sleep(2)
    g = d.board.gelaufen_seit(t)
    return not g, f"{len(g)} Motorsignale trotz Simulation"


@fall("Simulation auf Gerät A (nur zuschauen, ohne Controller), Gerät B fährt")
async def sim_ohne_controller(d):
    a = await d.ipad(sim=True); await a.ws.send_json({"sim": True}); a.pause = True
    b = await d.ipad(); await asyncio.sleep(0.5)
    t = time.monotonic(); b.armed, b.surge = True, 0.8; await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t)
    return not g, f"{len(g)} Motorsignale trotz Simulation"


# --- Server: Neustart, Absturz, Hänger --------------------------------------
@fall("Dienst wird während der Fahrt normal neu gestartet (SIGTERM)")
async def neustart_normal(d):
    p = await d.ipad(); await p.fahren()
    t = time.monotonic(); alt = d.proc; d.proc.terminate()
    x = await d.board.stillstand(12)
    try:
        await asyncio.wait_for(alt.wait(), 12); e = round(time.monotonic() - t, 1)
    except asyncio.TimeoutError:
        e = None
    return x is not None and x < 1 and e is not None and e < 5, f"{s(x)}, Server beendet nach {e if e else '>24'} s"


@fall("Server stürzt während der Fahrt ab (SIGKILL)")
async def absturz(d):
    p = await d.ipad(); await p.fahren()
    d.proc.kill(); x = await d.board.stillstand(15)
    return x is not None and x < 1, s(x)


@fall("Server stürzt ab, Board ist beim Neustart 2 s nicht erreichbar")
async def absturz_board_weg(d):
    p = await d.ipad(); await p.fahren()
    d.board.tot = True; d.proc.kill()
    n = d.starts
    while d.starts == n:
        await asyncio.sleep(0.02)
    await asyncio.sleep(2); d.board.tot = False
    x = await d.board.stillstand(10)
    return x is not None and x < 3, "danach " + s(x)


@fall("Ganzes Programm eingefroren (SIGSTOP)")
async def haenger_ganz(d):
    p = await d.ipad(); await p.fahren()
    d.proc.send_signal(signal.SIGSTOP); x = await d.board.stillstand(12)
    return x is not None and x < 5, s(x)


@fall("Server wartet auf eine hängende SD-Karte (8 s)")
async def haenger_sd(d):
    (d.home / "photos").mkdir(exist_ok=True)
    f = d.home / "photos/foto_1.jpg"; os.mkfifo(f)
    p = await d.ipad(); await p.fahren()

    async def hoch():
        try:
            async with d.http.post(f"http://127.0.0.1:{d.port}/upload?name=foto_1.jpg", data=b"x"):
                pass
        except Exception:
            pass
    asyncio.create_task(hoch()); await asyncio.sleep(0.2)
    x = await d.board.stillstand(8)
    fd = os.open(f, os.O_RDONLY | os.O_NONBLOCK); await asyncio.sleep(0.5); os.close(fd)
    return x is not None and x < 1, s(x)


# --- PWM-Board --------------------------------------------------------------
@fall("Ein einziger Übertragungsfehler zum Board im Stillstand, später Abriss")
async def board_wackler(d):
    p = await d.ipad(); p.pause = True; await asyncio.sleep(0.8)
    d.board.fehler = 1; await asyncio.sleep(0.5)
    p.pause = False; await p.fahren(); p.pause = True
    x = await d.board.stillstand(2.5)
    return x is not None and x < 0.8, s(x)


@fall("Board 1 s nicht erreichbar, während das iPad verstummt")
async def board_weg(d):
    p = await d.ipad(); await p.fahren()
    p.pause = True; d.board.tot = True; await asyncio.sleep(1); d.board.tot = False
    x = await d.board.stillstand(8)
    return x is not None and x < 1, "danach " + s(x)


@fall("Board verliert kurz den Strom (Wackelkontakt)")
async def board_strom(d):
    p = await d.ipad(); await p.fahren(); t0 = time.monotonic()
    d.board.einschalten(); await asyncio.sleep(3)
    aus = d.board.gelaufen_seit(t0)
    p.armed = False; await asyncio.sleep(.3); p.armed = True; await asyncio.sleep(.4)
    ok = d.board.laeuft()
    return bool(ok) and not aus, f"lief von selbst los: {bool(aus)}, danach wieder steuerbar: {bool(ok)}"


# --- Leck -------------------------------------------------------------------
@fall("Wasser im Rohr bei «Tiefe halten»: Alarm kommt an")
async def leck_alarm(d):
    p = await d.ipad(); await p.fahren(surge=0, hold=True)
    t = time.monotonic(); d.leck.write_text("nass")
    while time.monotonic() - t < 6 and (p.tele.get("leak") or {}).get("state") != "nass":
        await asyncio.sleep(0.05)
    z = (p.tele.get("leak") or {}).get("state"); dt = time.monotonic() - t
    return z == "nass", f"Meldung «{z}» nach {dt:.1f} s, Motoren unverändert {d.board.laeuft()}"


@fall("Wasser im Rohr, danach fällt der Fühler aus")
async def leck_fuehler_tot(d):
    p = await d.ipad(); await asyncio.sleep(1); d.leck.write_text("nass"); await asyncio.sleep(2)
    d.leck.write_text("kaputt"); await asyncio.sleep(8)
    z = p.tele["leak"]["state"]
    return z == "nass", f"Meldung danach: {z}"


@fall("Wasser im Rohr, während die Spannungsabfrage des Pi hängt")
async def leck_messwerte_haengen(d):
    p = await d.ipad(); await asyncio.sleep(1.2)
    d._prog(d.vcgencmd, "exec sleep 60"); await asyncio.sleep(1.2)
    d.leck.write_text("nass"); await asyncio.sleep(5)
    z = p.tele["leak"]["state"]
    return z == "nass", f"iPad zeigt «{z}», letzte Messwerte vor {time.monotonic() - p.tele_zeit:.1f} s"


# --- Umschalten und kaputte Daten -------------------------------------------
@fall("Aufbau, Richtung, Drosselung während der Fahrt umschalten")
async def umschalten(d):
    p = await d.ipad(); await p.fahren(); vor = d.board.laeuft()
    r = [await p.sagen(drive={"mode": "tisch"}), await p.sagen(drive={"dir": ["H1", -1]}),
         await p.sagen(drive={"yaw_dir": -1}), await p.sagen(throttle="voll")]
    return not any(x["ok"] for x in r) and d.board.laeuft() == vor, f"angenommen: {sum(x['ok'] for x in r)} von 4"


@fall("Fahrbefehl trägt «gesperrt», aber einen Stickwert")
async def gesperrt_mit_wert(d):
    p = await d.ipad(); await p.fahren(); p.armed = False; await asyncio.sleep(.3); p.pause = True
    t = time.monotonic()
    await p.ws.send_json({"surge": 0.8, "yaw": 0, "heave": 0, "armed": False}); await asyncio.sleep(0.3)
    g = d.board.gelaufen_seit(t)
    return not g, "Motor läuft trotzdem" if g else "steht"


@fall("3000 kaputte und unsinnige Nachrichten")
async def unsinn(d):
    z = random.Random(1); werte = [None, True, "x", [], {}, 1e308, -5, float("nan"), float("inf"), 10**400, 0.3, "nass"]
    schl = ["surge", "yaw", "heave", "m1", "armed", "sim", "drive", "throttle", "ping", "leak"]
    ab = 0; p = None
    for _ in range(3000):
        if p is None or p.zu or p.ws.closed:
            ab += p is not None
            p = await d.ipad(); p.pause = True
        try:
            await p.ws.send_str(json.dumps({k: z.choice(werte) for k in z.sample(schl, 4)}))
        except Exception:
            p.zu = True
        await asyncio.sleep(0)
    x = await d.board.stillstand(2)
    aussen = [us for _, _, us in d.board.verlauf if us and not 990 <= us <= 2010]
    return x is not None and not aussen and d.starts == 1 and ab == 0, \
        f"{s(x)}, Werte ausserhalb 1000–2000: {len(aussen)}, Verbindungsabbrüche: {ab}"


@fall("Einstellungsdatei nach Stromausfall halb geschrieben", '{"drive": {"dirs": {"H1"')
async def datei_halb(d):
    p = await d.ipad(); await asyncio.sleep(1.2)
    return True, f"Server startet, Richtungen {p.tele['drive']['dirs']}"


@fall("Einstellungsdatei enthält gültiges, aber falsches JSON", "null")
async def datei_null(d):
    return d.starts == 1, f"Server gestartet nach {d.starts} Versuch(en)"


async def main():
    a = argparse.ArgumentParser()
    a.add_argument("woerter", nargs="*")
    a.add_argument("--quelle", type=pathlib.Path, default=pathlib.Path(__file__).parents[2])
    a.add_argument("--json", type=pathlib.Path)
    o = a.parse_args()
    aus = []
    for name, titel, einst, f in FAELLE:
        if o.woerter and not any(w in name for w in o.woerter):
            continue
        d = Dienst(o.quelle.resolve(), einst)
        try:
            async with d:
                ok, text = await asyncio.wait_for(f(d), 60)
        except Exception as err:
            ok, text = False, f"{type(err).__name__}: {str(err)[-300:]}"
        aus.append({"name": name, "titel": titel, "ok": bool(ok), "text": text})
        print(f"{'OK    ' if ok else 'FEHLER'} {name:28} {titel}\n{'':7}{text}", flush=True)
    print(f"\n{sum(x['ok'] for x in aus)} von {len(aus)} Fällen in Ordnung")
    if o.json:
        o.json.write_text(json.dumps(aus, ensure_ascii=False, indent=1))
    sys.exit(not all(x["ok"] for x in aus))


if __name__ == "__main__":
    asyncio.run(main())
