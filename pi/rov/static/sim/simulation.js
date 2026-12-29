/*
 * Simulation statt Kamerabild (Einstellungen > Bild > ERSATZBILD)
 * ================================================================
 * Zeigt den 3D-See aus Sicht der Bordkamera. Das ROV darin bewegt sich nach den
 * gleichen Fahrbefehlen, die die Bedienseite an den Pi schickt: gleiche Sticks,
 * gleiche Drosselung, gleiches «Tiefe halten», und nur bei freigegebenem Antrieb.
 *
 * Wichtig: Die Simulation schaut nur zu. Sie schickt nichts an den Pi und hält
 * auch nichts zurück. Sind Akku und Thruster angeschlossen, laufen die echten Motoren mit!
 *
 * Die Dateien in diesem Ordner:
 *   three.min.js   3D-Bibliothek three.js r160 (MIT-Lizenz), liegt bei, weil der Pi kein Internet hat
 *   physics.js     Physik: Schub, Auftrieb, Widerstand, Kabelzug (aus dem 3D-Simulator)
 *   world.js       der See: Grund, Pflanzen, Fische, Licht (aus dem 3D-Simulator)
 *   rov-daten.js   Masse und Formen des ROV (aus dem 3D-Modell)
 *   simulation.js  diese Datei: verbindet alles mit der Bedienseite
 *
 * Benutzung:
 *   const sim = await startSimulation(canvas, () => befehl);
 *   sim.run(true | false)   laufen lassen oder anhalten
 *   sim.reset()             zurück zum Startplatz beim Steg
 *   sim.depth               aktuelle Tiefe in Metern
 */

const FILES = ['three.min.js', 'physics.js', 'world.js', 'rov-daten.js'];
const STEP = 1 / 240;             // Rechenschritt der Physik in Sekunden
const FRAME_MS = 1000 / 30;       // 30 Bilder pro Sekunde wie die Kamera (schont Akku und Steuerung)
const START = [0, -1.9, -6.5];    // Startplatz: vor dem Steg, 1.9 m tief
const DOCK = [0, 0.62, -2.1];     // hier ist das Netzwerkkabel am Steg festgemacht
const LEAD_G = 240;               // Blei vorne in der Wanne (Gramm), passend zum gezeichneten ROV
const REVERSE_MAX_US = 350;       // rückwärts höchstens «See», wie in mixer.py

// Ein gewöhnliches Script laden (nacheinander, denn sie bauen aufeinander auf)
const loadScript = (name) => new Promise((ok, fail) => {
  const s = document.createElement('script');
  s.src = '/static/sim/' + name; s.onload = ok;
  s.onerror = () => fail(new Error(name + ' lässt sich nicht laden'));
  document.head.append(s);
});

/* getCommand() liefert bei jedem Bild den aktuellen Befehl:
   { surge, yaw, heave: -1..+1, armed: true/false, limit: Drosselung in µs, holdUs: Druck in µs oder 0 } */
export async function startSimulation(canvas, getCommand) {
  for (const f of FILES) await loadScript(f);
  const T = window.THREE, P = window.ROVPhysics, W = window.ROVWorld;

  // --- Bild ---
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.outputColorSpace = T.LinearSRGBColorSpace;
  renderer.toneMapping = T.NoToneMapping;
  const scene = new T.Scene();
  scene.add(new T.HemisphereLight(0xeaf6ea, 0x7f8a6c, 2.4));
  const sun = new T.DirectionalLight(0xfffbe8, 2.2); sun.position.set(0.35, 1, 0.25); scene.add(sun);
  // Weitwinkel wie die echte Kamera: 102 Grad waagrecht
  const cam = new T.PerspectiveCamera(2 * Math.atan(Math.tan(51 / 57.3) * 9 / 16) * 57.3, 16 / 9, 0.012, 400);
  const solids = [], lake = W.buildLake(scene, solids);
  // Klares Wasser (Einstellung «Sicht» im 3D-Simulator): wie rasch Farben verblassen, Trübung, Wasserfarbe
  W.U.uK.value.set(0.15, 0.065, 0.10); W.U.uC.value.set(0.115, 0.06, 0.075); W.U.uW.value.set(0xa4e3c0);
  W.U.uLi.value = 0;   // keine Lampen

  // --- ROV ---
  // Bis zur ersten Freigabe bleibt das ROV am Startplatz, als würdest du es festhalten.
  // Danach steigt es ohne «Tiefe halten» langsam auf, wie das echte.
  let released = false;
  const S = P.create(ROV_DATA_UM);
  S.ground = W.ground;
  Object.assign(S.p, {
    anchor: DOCK, leadG: LEAD_G, leadShift: 0, mix: true, lean: true, revMax: REVERSE_MAX_US,
    batt: false, floats: false, cableD: 0.0062, cableNet: -2, cableMass: 26, tether: true, tetherLen: 0,
  });
  S.rebuild();
  // Nur Hindernisse in der Nähe prüfen, das spart Rechenzeit
  const near = () => {
    S.solids = solids.filter((o) => {
      const mid = P.mul(P.add(o.a, o.b), 0.5), half = P.len(P.add(o.a, P.mul(o.b, -1))) / 2;
      return P.len(P.add(mid, P.mul(S.pos, -1))) < 1 + o.r + half;
    });
  };
  const reset = () => { S.reset(START.slice()); S.settle(); near(); released = false; };
  reset();

  // --- Ablauf ---
  function advance(dt) {
    const c = getCommand(), on = c.armed;
    if (on) released = true;
    S.cmd = on ? { surge: c.surge, yaw: c.yaw, heave: c.heave } : { surge: 0, yaw: 0, heave: 0 };
    S.p.limit = c.limit;
    // «Tiefe halten»: Druck in µs -> Gramm nach unten, für beide Hub-Thruster zusammen
    S.p.hold = on && c.holdUs ? 1 : 0;
    S.p.holdG = S.p.hold ? 2 * Math.abs(P.thrustOf(-c.holdUs, S.p.volt)[0]) / P.G * 1000 : 0;
    near();
    if (released) for (rest += dt; rest >= STEP; rest -= STEP) S.step(STEP);
    if (!S.pos.every(Number.isFinite)) reset();   // Notbremse, falls die Rechnung entgleist
    W.U.uT.value += dt;
    lake.step(dt, S.p.current, S.pos);
    cam.position.set(...P.add(S.pos, P.rot(S.q, [0, 0, -0.212])));   // Kamera sitzt vorne in der Kuppel
    cam.quaternion.set(...S.q);
  }
  function draw() {
    // Bildgrösse dem Feld anpassen, höchstens 1280 Punkte breit
    const w = Math.min(1280, Math.round(canvas.clientWidth * Math.min(2, devicePixelRatio || 1)));
    if (!w) return;
    const h = Math.round(w * 9 / 16);
    if (canvas.width !== w || canvas.height !== h) renderer.setSize(w, h, false);
    lake.motes.material.uniforms.uH.value = h * 0.9;
    renderer.render(scene, cam);
  }

  let rest = 0, last = 0, running = false;
  function frame(t) {
    if (!running) return;
    requestAnimationFrame(frame);
    if (t - last < FRAME_MS - 4) return;
    const dt = Math.min(0.1, (t - last) / 1000);  // nach einer Pause nicht nachholen
    last = t;
    advance(dt); draw();
  }
  return {
    reset, advance, draw, state: S,
    get depth() { return Math.max(0, -S.pos[1]); },
    run(on) {
      if (on === running) return;
      running = on;
      if (on) { last = performance.now(); requestAnimationFrame(frame); }
    },
  };
}
