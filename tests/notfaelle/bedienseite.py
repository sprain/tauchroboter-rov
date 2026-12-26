#!/usr/bin/env python3
"""Notfälle mit der echten Bedienseite in einem Browser (Chromium), Controller nachgebildet.

Aufruf:  python3 tests/notfaelle/bedienseite.py [--quelle ../anderer-stand]
Braucht aiohttp und playwright («playwright install chromium»). Safari auf dem
iPad kann sich in Einzelheiten anders verhalten.
"""
import argparse
import asyncio
import pathlib
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).parent))
from playwright.async_api import async_playwright   # noqa: E402
from pruefstand import Dienst   # noqa: E402

CONTROLLER = """
window.__pad = { id: 'Test-Controller', index: 0, connected: true, mapping: 'standard', timestamp: 0,
  axes: [0,0,0,0], buttons: Array.from({length: 17}, () => ({pressed: false, value: 0})) };
navigator.getGamepads = () => [window.__pad];
"""
FAELLE = []


def fall(titel):
    def deko(f):
        FAELLE.append((f.__name__, titel, f))
        return f
    return deko


async def seite(d, browser, **merken):
    """Bedienseite öffnen und Startbildschirm antippen. merken = gespeicherte Einstellungen."""
    ctx = await browser.new_context(viewport={"width": 1180, "height": 820})
    p = await ctx.new_page()
    p.fehler = []
    p.on("pageerror", lambda e: p.fehler.append(str(e)))
    js = "".join(f"if(localStorage.getItem('rov.{k}')===null)localStorage.setItem('rov.{k}','{v}');" for k, v in merken.items())
    await p.add_init_script(CONTROLLER + js)
    await p.goto(f"http://127.0.0.1:{d.port}/")
    await starten(p)
    return p


async def starten(p):
    await p.wait_for_function("window.state && state.telemetry !== null", timeout=15000)
    for _ in range(40):
        if await p.evaluate("state.booted"):
            return
        await p.evaluate("document.getElementById('boot').click()")
        await asyncio.sleep(0.25)
    raise RuntimeError("Startbildschirm geht nicht weg")


async def freigeben(p):
    await p.evaluate("__pad.buttons[3] = {pressed: true, value: 1}")
    await asyncio.sleep(1.3)
    await p.evaluate("__pad.buttons[3] = {pressed: false, value: 0}")
    return await p.evaluate("state.armed")


async def fahren(d, p):
    ok = await freigeben(p)
    await p.evaluate("__pad.axes = [0,-1,0,0]")
    await asyncio.sleep(0.4)
    return ok and bool(d.board.laeuft())


def s(x):
    return "läuft weiter" if x is None else f"Stopp nach {x:.2f} s"


@fall("Controller aus oder leer")
async def controller_weg(d, b):
    p = await seite(d, b); f = await fahren(d, p)
    await p.evaluate("__pad = null"); x = await d.board.stillstand(2)
    return f and x is not None and not await p.evaluate("state.armed"), s(x)


@fall("Controller weg bei eingeschalteter Touch-Steuerung und «Tiefe halten»")
async def controller_weg_touch(d, b):
    p = await seite(d, b, touch="true")
    await p.evaluate("send({drive:{mode:'rov'}}); send({drive:{hold:true}})"); await asyncio.sleep(.3)
    f = await fahren(d, p)
    await p.evaluate("__pad = null"); x = await d.board.stillstand(2)
    return f and x is not None and not await p.evaluate("state.armed"), f"{s(x)}, noch freigegeben: {await p.evaluate('state.armed')}"


@fall("Seite neu laden mit gehaltenem Stick")
async def neu_laden(d, b):
    p = await seite(d, b); f = await fahren(d, p)
    asyncio.create_task(p.reload()); x = await d.board.stillstand(3)
    await asyncio.sleep(1); await starten(p); t = time.monotonic()
    await p.evaluate("__pad.axes = [0,-1,0,0]"); await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t)
    return f and x is not None and not g, f"{s(x)}, danach {len(g)} Motorsignale ohne Freigabe"


@fall("iPad schläft ein / App gewechselt")
async def schlaeft(d, b):
    p = await seite(d, b); f = await fahren(d, p)
    await p.evaluate("Object.defineProperty(document,'hidden',{value:true,configurable:true}); document.dispatchEvent(new Event('visibilitychange'))")
    x = await d.board.stillstand(2); await asyncio.sleep(0.5)
    await p.evaluate("Object.defineProperty(document,'hidden',{value:false}); document.dispatchEvent(new Event('visibilitychange'))")
    t = time.monotonic(); await asyncio.sleep(1); g = d.board.gelaufen_seit(t)
    return f and x is not None and not g, f"{s(x)}, nach dem Aufwachen {len(g)} Motorsignale"


@fall("Seite friert 5 s ein")
async def eingefroren(d, b):
    p = await seite(d, b); f = await fahren(d, p)
    asyncio.create_task(p.evaluate("{const t=Date.now(); while(Date.now()-t<5000);}"))
    x = await d.board.stillstand(4)
    return f and x is not None and x < 0.9, s(x)


@fall("Server stürzt ab, Stick bleibt gehalten")
async def absturz(d, b):
    p = await seite(d, b); f = await fahren(d, p); d.proc.kill()
    x = await d.board.stillstand(8); t = time.monotonic(); await asyncio.sleep(4)
    g = d.board.gelaufen_seit(t)
    return f and x is not None and x < 1 and not g, f"{s(x)}, nach Neustart {len(g)} Motorsignale ohne neue Freigabe"


@fall("Simulation ein- und ausschalten mit gehaltenem Stick, dazwischen Seite neu laden")
async def simulation(d, b):
    p = await seite(d, b); t = time.monotonic()
    await p.evaluate("applySetting('ersatz','true')"); await asyncio.sleep(1)
    await freigeben(p); await p.evaluate("__pad.axes = [0,-1,1,-1]"); await asyncio.sleep(1)
    await p.reload(); await starten(p); await freigeben(p)
    await p.evaluate("__pad.axes = [0,-1,1,-1]"); await asyncio.sleep(0.5)
    await p.evaluate("applySetting('ersatz','false')"); await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t); f = await fahren(d, p)
    return not g and f, f"{len(g)} Motorsignale, danach wieder fahrbar: {f}"


@fall("Zweites iPad will auch fahren")
async def zweites_ipad(d, b):
    p = await seite(d, b); q = await seite(d, b); f = await fahren(d, p)
    await freigeben(q); await q.evaluate("__pad.axes = [0,1,0,0]"); t = time.monotonic(); await asyncio.sleep(1)
    with d.board.lock:
        n = sum(1 for z, k, _ in d.board.verlauf if z > t and k == 0)
    a, c = await p.evaluate("state.armed"), await q.evaluate("state.armed")
    return f and n <= 1 and a and not c, f"Wert in 1 s {n}-mal gewechselt; freigegeben: erstes {a}, zweites {c}"


@fall("Simulation auf anderem iPad: Freigeben geht nicht")
async def sim_anderes_ipad(d, b):
    q = await seite(d, b, ersatz="true"); p = await seite(d, b); await asyncio.sleep(1.2); t = time.monotonic()
    await freigeben(p); await p.evaluate("__pad.axes = [0,-1,0,0]"); await asyncio.sleep(1)
    g = d.board.gelaufen_seit(t); a = await p.evaluate("state.armed")
    return not g and not a, f"{len(g)} Motorsignale, Seite zeigt freigegeben: {a}, Simulation noch an: {await q.evaluate('state.ersatz')}"


async def main():
    a = argparse.ArgumentParser()
    a.add_argument("woerter", nargs="*")
    a.add_argument("--quelle", type=pathlib.Path, default=pathlib.Path(__file__).parents[2])
    o = a.parse_args()
    platz, gut = asyncio.Semaphore(2), []
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()

        async def einer(name, titel, f):
            async with platz:
                d = Dienst(o.quelle.resolve())
                # In der Kopie: Zustand der Seite für den Test von aussen lesbar machen
                with open(d.rov / "static/app.js", "a") as js:
                    js.write("\nObject.assign(window, { state, send, applySetting });\n")
                try:
                    async with d:
                        ok, text = await asyncio.wait_for(f(d, browser), 60)
                except Exception as err:
                    ok, text = False, f"{type(err).__name__}: {str(err)[-400:]}"
                gut.append(ok)
                print(f"{'OK    ' if ok else 'FEHLER'} {name:22} {titel}\n{'':7}{text}", flush=True)
        await asyncio.gather(*(einer(*x) for x in FAELLE if not o.woerter or any(w in x[0] for w in o.woerter)))
        await browser.close()
    print(f"\n{sum(map(bool, gut))} von {len(gut)} Fällen in Ordnung")
    sys.exit(not all(gut))


if __name__ == "__main__":
    asyncio.run(main())
