// app.js – Hauptprogramm der Bedienseite.
//
// Was hier passiert, in Kürze:
//   1. Startsequenz zeigen (prüft Steuer-Link, Video, Controller).
//   2. Livebild per WebRTC holen (video.js) und auf Wunsch stabilisieren (stabilizer.js).
//   3. 20-mal pro Sekunde Controller oder Touch-Sticks lesen und die Werte an den Pi schicken.
//   4. Alle Anzeigen (HUD) laufend aktualisieren.
//
// Belegung PS4-Controller (Safari, «Standard-Layout»):
//   Zwei Belegungen, umschaltbar mit STICK.layout (unten):
//   «klassisch» (frühere Belegung, abgeschaltet):
//     Linker Stick  vor/zurück   = SCHUB (vorwärts/rückwärts)
//     Linker Stick  links/rechts = DREHEN
//     Rechter Stick vor/zurück   = HÖHE (auf/ab), links/rechts ohne Wirkung
//   «neu» (gilt, im Simulator als «B» gewählt):
//     Linker Stick  vor/zurück   = SCHUB, links/rechts ohne Wirkung
//     Rechter Stick links/rechts = DREHEN, vor/zurück = HÖHE. Die kleinere Richtung
//     wird unterdrückt, solange sie klar kleiner ist als die grössere: Wer nur
//     dreht, taucht nicht aus Versehen. Schräg gedrückt geht beides zugleich.
//   Kleine Ausschläge zählen in beiden Belegungen nicht (Totzone, siehe STICK).
//   △ Dreieck = Antrieb: 1 Sekunde HALTEN = freigeben, kurz drücken = sofort sperren
//   OPTIONS   = Einstellungen öffnen/schliessen. Darin: linker Stick (oder
//               Steuerkreuz) wählt, ✕ bestätigt, L1/R1 wechselt den Reiter,
//               ○ oder OPTIONS schliesst.
//   L1        = Aufnahme starten/stoppen
//   R1        = Foto   (wie die Knöpfe auf dem Bildschirm: REC links, Foto rechts)
//   ▢ Viereck = Bildstabilisierung ein/aus
//   ○ Kreis   = Fokus AUTO
//   ✕ Kreuz   = Meldung des Lecksensors bestätigen (Ton aus)
//   Steuerkreuz hoch/runter = Fokus näher/weiter
//   Steuerkreuz links/rechts = Leistung weniger/mehr (25/50/75/100 %)

import { VideoLink } from './video.js';
import { Stabilizer, STAB_LEVELS } from './stabilizer.js';
import { LocalRecorder } from './recorder.js';
import { Gallery } from './gallery.js';
import { PiFiles } from './files.js';

// ===== Einstellungen ======================================================
// Kleine Ausschläge ignorieren (gleiche Regel wie im Simulator). Werte leicht änderbar:
const STICK = {
  layout: 'neu',         // 'neu' (gilt, Manuels Wahl im Simulator) oder 'klassisch'
  deadzone: 0.12,    // Ausschläge unter 12 % gelten als 0, darüber beginnt es wieder bei 0
  lockRatio: 0.30,   // rechter Stick: Nebenrichtung unter 30 % der Hauptrichtung = 0 …
  lockSoft: 0.20,    // … und zwischen 30 % und 50 % weich (S-Kurve) wieder eingeblendet
  // Gleiche Werte wie im 3D-Simulator. Reihenfolge: Totzone, dann rechter Stick
  // Nebenrichtung dämpfen, dann Feingefühl, dann Höchstleistung.
};
// Feingefühl der Sticks («Expo», 0..1). 0 = Stick-Weg und Leistung wachsen
// gleichmässig. Je grösser, desto feiner lässt sich um die Mitte herum steuern:
// Bei 0.5 gibt der Stick auf halbem Weg nur ca. 31 % statt 50 %, bei 0.8 ca. 20 %
// – am Anschlag aber immer 100 %. Gut zum ruhigen Filmen.
const EXPO_STEPS = { aus: 0, mittel: 0.5, stark: 0.8 };   // wählbar in den Einstellungen
const POWER_STEPS = [0.25, 0.5, 0.75, 1];   // wählbare Höchstleistung
const SEND_HZ = 20;           // so oft pro Sekunde Werte an den Pi schicken
const PING_MS = 1000;         // so oft die Verbindung messen
const LINK_TIMEOUT_MS = 3000; // so lange ohne Antwort vom Pi -> «Verbindung verloren»
const SEARCH_AFTER_MS = 10000;   // so lange rot «Verbindung verloren», danach «ROV wird gesucht»
const SEARCH_RELOAD_MS = 15000;  // war er so lange weg: beim Wiederfinden Seite neu laden
const HOLD_TO_ARM_MS = 1000;  // Touch-Freigabe: so lange gedrückt halten
const ARMBAR_FADE_MS = 3000;  // «ANTRIEB AKTIV» blendet sich nach dieser Zeit aus

// Fokus-Stufen in der Reihenfolge von «weit weg» bis «nah» (muss zu server.py passen)
const FOCUS_ORDER = ['inf', '2m', '1m', '50cm'];
const FOCUS_LABEL = { auto: 'AUTO', inf: 'UNENDLICH', '2m': '2 M', '1m': '1 M', '50cm': '50 CM', point: 'PUNKT' };

// Tasten-Nummern im Standard-Layout der Gamepad-API
const BTN = { PS: 16, CROSS: 0, CIRCLE: 1, SQUARE: 2, TRIANGLE: 3, SHARE: 8, OPTIONS: 9, L1: 4, R1: 5, L2: 6, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

// Kurzform: $('conn') statt document.getElementById('conn')
const $ = (id) => document.getElementById(id);

// ===== Gespeicherte Einstellungen =========================================
// localStorage = kleiner Speicher im Browser, überlebt das Neuladen der Seite.
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('rov.' + key); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem('rov.' + key, JSON.stringify(value)); } catch {} },
};

// ===== Zustand ===========================================================
// Alles, was die Seite «weiss», steht an einem Ort. Die Anzeigen lesen nur hier.
const state = {
  armed: false,                          // Antrieb freigegeben?
  rot180: store.get('rot180', false),    // Bild gedreht?
  ersatz: store.get('ersatz', false),    // Simulation statt Kamerabild (Tisch-Test)?
  stab: store.get('stab', false),        // Stabilisierung an?
  touch: store.get('touch', false),      // Touch-Sticks eingeblendet?
  sound: store.get('sound', true),       // Töne an?
  motorSound: store.get('motorSound', true),     // Motorgeräusch an? (Einstellungen > Allgemein)
  motorVolume: store.get('motorVolume', 0.6),    // Lautstärke Motorgeräusch 0..1
  scifi: store.get('scifi', true),       // Filmeffekt (Streifen, dunkle Ecken, Fadenkreuz)?
  power: store.get('power', 0.5),        // Höchstleistung 0.25..1 (Einstellungen)
  expo: store.get('expo', 'mittel'),     // Feingefühl der Sticks (Einstellungen)
  stabLevel: store.get('stabLevel', 'mittel'),   // Stärke der Stabilisierung (Einstellungen)
  settingsOpen: false,                   // Einstellungs-Fenster offen?
  settingsTab: 'steuerung',              // welcher Reiter
  recording: false, recBusy: false,      // Aufnahme auf dem Pi läuft? / wird gerade umgeschaltet?
  recMode: store.get('recMode', 'pi'),   // wo aufnehmen: 'pi', 'ipad' oder 'both' (Einstellungen)
  uploading: 0,                          // wie viele Dateien gerade zum Pi unterwegs sind
  photoMode: store.get('photoMode', 'voll'),   // 'schnell' (1080p vom iPad) oder 'voll' (4608×2592 vom Pi)
  photoBusy: false,                      // Pi macht gerade ein Foto
  throttle: null,                        // Drosselung (kommt vom Pi): 'tisch', 'see' oder 'voll'
  drive: null,                           // Antrieb (kommt vom Pi): {mode, hold, hold_us, dirs, yaw_dir}
  videoMode: null, videoBusy: false,     // Video-Auflösung (kommt vom Pi) / wird umgestellt
  recStart: 0,                           // Startzeitpunkt der Aufnahme (für die Uhr)
  axes: { surge: 0, yaw: 0, heave: 0 },  // was an den Pi geht (-1..+1)
  sticks: { lx: 0, ly: 0, rx: 0, ry: 0 },// rohe Stick-Stellungen für die Anzeige
  source: null,                          // 'CONTROLLER', 'TOUCH' oder null
  padName: '',
  rtt: null,                             // Reaktionszeit der Verbindung in ms
  lastHeard: 0,                          // wann zuletzt etwas vom Pi kam
  telemetry: null,                       // letzte Messwerte vom Pi
  focus: 'auto', focusBusy: false,
  booted: false,                         // Startsequenz vorbei?
};

// ===== Bildschirmhöhe =====================================================
// Safari meldet die Höhe in CSS je nach Modus (Browser, Web-App) unterschiedlich.
// window.innerHeight ist immer die wirklich sichtbare Höhe -> an CSS weitergeben.
function updateVh() { document.documentElement.style.setProperty('--vh', window.innerHeight + 'px'); }
updateVh();
window.addEventListener('resize', updateVh);
window.addEventListener('orientationchange', () => setTimeout(updateVh, 300));

// ===== Töne ==============================================================
// Kleine Piepser wie im Film, direkt im Browser erzeugt (kein Ton-Datei nötig).
// Safari erlaubt Töne erst nach einer Berührung: darum startet audio erst beim
// Antippen der Startsequenz.
let audio = null;
function beep(freqs, dur = 0.08, type = 'square', vol = 0.04) {
  // Während Ausschalten/Neustart: gar keine Piepser (auch kein Alarm)
  if (!audio || !state.sound || state.rebooting || state.shutdown) return;
  let t = audio.currentTime;
  for (const f of freqs) {
    const osc = audio.createOscillator();   // Tongenerator
    const gain = audio.createGain();        // Lautstärkeregler
    osc.type = type; osc.frequency.value = f;
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);   // weich ausklingen
    osc.connect(gain).connect(audio.destination);
    osc.start(t); osc.stop(t + dur);
    t += dur * 1.1;
  }
}
// ----- Töne aus Dateien (selbst erzeugt) -----
// Auslöser und Aufnahme-Start/-Stopp sind selbst erzeugt mit
// tools/make_sounds.py (reine Rechnung, keine fremden Tondateien) – dürfen
// also frei weitergegeben werden. Neu erzeugen: python3 tools/make_sounds.py static/sounds
// Die Dateien liegen in static/sounds/. Fehlt eine, gibt es beim Auslöser
// keinen Ton, bei der Aufnahme einen einfachen Piepser (siehe SFX).
const SAMPLES = { shutter: 'shutter.m4a', recStart: 'rec_start.m4a', recStop: 'rec_stop.m4a' };
const sampleBufs = {};
async function loadSamples() {
  for (const [key, file] of Object.entries(SAMPLES)) {
    try {
      const data = await (await fetch('/static/sounds/' + file)).arrayBuffer();
      sampleBufs[key] = await audio.decodeAudioData(data);   // in abspielbare Form bringen
    } catch (e) { /* Datei fehlt */ }
  }
}
function playSample(key, fallback, vol = 1) {
  if (!audio || !state.sound || state.rebooting || state.shutdown) return;
  const buf = sampleBufs[key];
  if (!buf) return fallback();
  const src = audio.createBufferSource(); src.buffer = buf;
  const gain = audio.createGain(); gain.gain.value = vol;   // Lautstärke (1 = Original)
  src.connect(gain).connect(audio.destination); src.start();
}

const SFX = {
  arm:    () => beep([523, 784, 1046], 0.09),
  disarm: () => beep([880, 440], 0.12, 'sawtooth'),
  click:  () => beep([1200], 0.03, 'sine', 0.05),
  alarm:  () => beep([440, 330, 440, 330], 0.15, 'sawtooth', 0.05),
  // Aufnahme: wie eine Videokamera – Start = zwei helle Pieptöne, Stopp = ein tiefer Ton
  // Lecksensor: feucht = zwei ruhige Töne, nass = schnelle Sirene (klingt anders als «alarm»)
  damp:   () => beep([660, 520], 0.22, 'triangle', 0.12),
  wet:    () => beep([1100, 760, 1100, 760, 1100, 760], 0.11, 'square', 0.09),
  recOn:  () => playSample('recStart', () => beep([1320, 1320], 0.07, 'sine', 0.07)),
  recOff: () => playSample('recStop', () => beep([660], 0.22, 'sine', 0.07)),
  shutter: () => playSample('shutter', () => {}),   // ohne Datei: kein Ton
  edge:   () => beep([140], 0.09, 'triangle', 0.12),   // dumpf: «hier geht es nicht weiter»
  boot:   () => beep([220, 440, 880], 0.07, 'sine', 0.06),
};

// ===== Meldungen ==========================================================
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 1800);
}

// ===== Video ==============================================================
const video = $('video');
const link = new VideoLink(video, 'cam');
link.start();

let stabCss = '';   // was die Stabilisierung gerade verlangt (Zoom + Verschiebung)
// Drehung und Stabilisierung zusammensetzen. Reihenfolge wichtig: zuerst
// (rechts) verschieben und zoomen im ungedrehten Bild, dann (links) drehen.
function applyTransform() {
  video.style.transform = (state.rot180 ? 'rotate(180deg) ' : '') + stabCss;
}
const stabilizer = new Stabilizer(video, (css) => { stabCss = css; applyTransform(); });
stabilizer.setEnabled(state.stab);
stabilizer.setLevel(state.stabLevel);

// Wächter: Kommt 3 Sekunden lang kein Bild, obwohl verbunden, neu verbinden.
let frozenSeconds = 0;
setInterval(async () => {
  const s = await link.updateStats().catch(() => ({}));
  // s.fps fehlt in der ersten Sekunde nach dem Verbinden: dann nicht zählen
  frozenSeconds = (link.state === 'ok' && s.fps === 0) ? frozenSeconds + 1 : 0;
  if (frozenSeconds >= 3) { frozenSeconds = 0; link.start(); }
}, 1000);

// ===== Verbindung zum Pi (WebSocket) =====================================
let ws;
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => {
    state.lastHeard = performance.now();
    send({ sim: state.ersatz });     // sofort melden, ob hier die Simulation läuft
    // War der ROV länger weg (z.B. ausgeschaltet und wieder an), Seite neu laden:
    // so kommen auch geänderte Dateien und ein frisches Video. Ungesicherte
    // iPad-Fotos/-Videos bleiben erhalten (liegen im Browser-Speicher).
    if (state.searchingSince && performance.now() - state.searchingSince > SEARCH_RELOAD_MS) location.reload();
  };
  ws.onmessage = (ev) => {
    state.lastHeard = performance.now();     // jedes Lebenszeichen zählt
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'pong') state.rtt = performance.now() - msg.t;
    if (msg.type === 'telemetry') {
      state.telemetry = msg;
      if (!state.focusBusy && msg.focus) state.focus = msg.focus;
      if (!state.videoBusy) state.videoMode = msg.video;
      if (msg.throttle) state.throttle = msg.throttle;
      if (msg.drive) state.drive = msg.drive;
      // Aufnahme-Zustand vom Pi übernehmen (stimmt auch nach Neuladen der Seite)
      if (!state.recBusy) {
        state.recording = !!msg.recording;
        // Startzeit so setzen, dass die Uhr zur Zeit auf dem Pi passt.
        // Nur bei mehr als 1,5 s Abweichung korrigieren, sonst ruckelt die Anzeige.
        const start = performance.now() - msg.rec_seconds * 1000;
        if (state.recording && !localRec.recording && Math.abs(start - state.recStart) > 1500) state.recStart = start;
      }
    }
    if (msg.type === 'focus') onFocusReply(msg);
    if (msg.type === 'record') onRecordReply(msg);
    if (msg.type === 'shutdown') onShutdownReply(msg);
    if (msg.type === 'reboot') onRebootReply(msg);
    if (msg.type === 'photo') onPhotoReply(msg);
    if (msg.type === 'video') onVideoReply(msg);
    if (msg.type === 'leak') onLeakReply(msg);
    // Der Pi nimmt von diesem Gerät keine Fahrbefehle an (z.B. fährt ein anderes)
    if (msg.type === 'stop' && state.armed) { disarm(msg.reason); SFX.alarm(); }
    if (msg.type === 'drive') {
      if (msg.drive) state.drive = msg.drive;
      if (msg.ok) toast('ANTRIEB: ' + driveText());
      else { toast(msg.error === 'antrieb aktiv' ? 'ERST ANTRIEB SPERREN' : 'ANTRIEB FEHLER'); SFX.alarm(); }
    }
    if (msg.type === 'throttle') {
      if (msg.ok) { state.throttle = msg.throttle; toast('DROSSELUNG: ' + msg.throttle.toUpperCase()); }
      else { toast(msg.error === 'antrieb aktiv' ? 'ERST ANTRIEB SPERREN' : 'DROSSELUNG FEHLER'); SFX.alarm(); }
    }
  };
  ws.onclose = () => {
    if (state.armed) disarm('VERBINDUNG WEG');   // Sicherheit: sofort sperren
    setTimeout(connect, 1000);                   // nach 1 s neu versuchen
  };
}
connect();
const wsOpen = () => ws && ws.readyState === WebSocket.OPEN;
const linkAlive = () => wsOpen() && performance.now() - state.lastHeard < LINK_TIMEOUT_MS;
const send = (obj) => { if (wsOpen()) ws.send(JSON.stringify(obj)); };

// Latenz messen: Zeitstempel hinschicken, der Pi schickt ihn sofort zurück
setInterval(() => send({ ping: performance.now() }), PING_MS);

// ===== Lecksensor =========================================================
// Der Pi meldet jede Sekunde: trocken, feucht (Warnung) oder nass (Alarm).
// «Bestätigen» stellt nur den Ton ab und nimmt die Meldung aus dem Bild. Sie
// kommt wieder, wenn es schlimmer wird oder ein weiterer Fühler anschlägt.
const LEAK_LEVEL = { trocken: 0, feucht: 1, nass: 2 };
let leakAck = 0, leakAckWhere = [];      // bis zu welcher Stufe / welche Fühler bestätigt
let leakShown = '', lastLeakBeep = 0;    // was gerade im Bild steht (für den Ton beim Erscheinen)
const leakLevel = () => LEAK_LEVEL[state.telemetry?.leak?.state] ?? 0;
function ackLeak() {
  if (!leakShown) return;
  leakAck = leakLevel(); leakAckWhere = [...state.telemetry.leak.where]; SFX.click();
}
$('leakbar').onclick = ackLeak;
function calibrateLeak() {
  if (state.leakBusy) return;
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
  state.leakBusy = true; SFX.click(); send({ leak: 'calibrate' });
  toast('LECKSENSOR MISST 5 S …');
  setTimeout(() => { state.leakBusy = false; }, 8000);   // falls keine Antwort kommt
}
function onLeakReply(msg) {
  state.leakBusy = false;
  if (msg.ok) { toast('LECKSENSOR EINGEMESSEN'); SFX.click(); }
  else {
    toast(/nass|feucht/.test(msg.error) ? 'FÜHLER ZUERST TROCKNEN' : 'LECKSENSOR: KEINE MESSWERTE');
    SFX.alarm();
  }
}
function renderLeak(alive) {
  const leak = state.telemetry?.leak;
  const level = alive && leak ? leakLevel() : 0;
  // Blass = keine Messwerte oder noch nicht eingemessen (dann nur Alarm, keine Warnung)
  chip('leak', !leak?.state ? '--' : leak.state.toUpperCase(),
       level === 2 ? 'bad' : level === 1 ? 'warn' : leak?.calibrated ? '' : 'off');
  if (alive && leak?.state === 'trocken') { leakAck = 0; leakAckWhere = []; }   // wieder trocken: von vorn
  const fresh = level > leakAck || (level > 0 && level === leakAck && leak.where.some((w) => !leakAckWhere.includes(w)));
  const show = state.booted && fresh;
  $('leakbar').classList.toggle('show', show);
  if (!show) { leakShown = ''; return; }
  const where = leak.where.join(' + ').toUpperCase();
  const wet = level === 2;
  $('leakbar').classList.toggle('wet', wet);
  $('leak-title').textContent = wet ? 'WASSER IM ROHR · ' + where : 'FEUCHTIGKEIT IM ROHR · ' + where;
  $('leak-hint').textContent = (wet ? 'SOFORT AUFTAUCHEN' : 'BEOBACHTEN, IM ZWEIFEL AUFTAUCHEN')
    + (state.source === 'CONTROLLER' ? '  ·  ✕ = TON AUS' : '  ·  TIPPEN = TON AUS');
  const now = performance.now();
  const key = level + where;
  if (key !== leakShown) {                       // neu erschienen: Ton und Vibration
    leakShown = key; lastLeakBeep = now;
    if (wet) { SFX.wet(); rumble(1, 600); } else { SFX.damp(); rumble(0.4, 250); }
  } else if (now - lastLeakBeep > (wet ? 1500 : 15000)) {   // Alarm dauernd, Warnung nur ab und zu
    lastLeakBeep = now;
    if (wet) { SFX.wet(); rumble(1, 300); } else SFX.damp();
  }
}

// ===== Aktionen (Knöpfe, Controller-Tasten) ===============================
function arm() {
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); SFX.alarm(); return; }
  if (!state.source) { toast('KEINE EINGABE'); return; }
  state.armed = true; state.armedAt = performance.now(); SFX.arm();
  // Kein toast: das grüne «ANTRIEB AKTIV» erscheint an derselben Stelle
  $('toast').classList.remove('show');
  rumble(0.6, 200);
}
// reason: Grund als kurze Meldung (z.B. 'VERBINDUNG WEG'). Ohne Grund (normales
// Sperren per Taste) keine Meldung – das rote «ANTRIEB GESPERRT» in der Mitte reicht.
function disarm(reason) {
  if (!state.armed) return;
  state.armed = false; SFX.disarm();
  $('armbar').classList.remove('show');   // grünes «ANTRIEB AKTIV» sofort weg
  if (reason) toast(reason); else $('toast').classList.remove('show');
  rumble(1, 120);
}
const toggleArm = () => (state.armed ? disarm() : arm());

function toggleRot() {
  state.rot180 = !state.rot180; store.set('rot180', state.rot180);
  applyTransform(); SFX.click();
  toast(state.rot180 ? 'BILD GEDREHT 180°' : 'BILD NORMAL');
}
function toggleStab() {
  state.stab = !state.stab; store.set('stab', state.stab);
  stabilizer.setEnabled(state.stab);
stabilizer.setLevel(state.stabLevel); SFX.click();
  toast(state.stab ? 'STABILISIERUNG EIN' : 'STABILISIERUNG AUS');
}
function toggleTouch() {
  state.touch = !state.touch; store.set('touch', state.touch); SFX.click();
  if (!state.touch && state.source === 'TOUCH') disarm();
  toast(state.touch ? 'TOUCH-STEUERUNG EIN' : 'TOUCH-STEUERUNG AUS');
}
// Filmeffekt aus = bestmögliches, unverfälschtes Bild
// Höchstleistung wählen: begrenzt, wie stark die Motoren bei Stick am Anschlag drehen
function setPower(p) {
  state.power = p; store.set('power', p); SFX.click();
  toast('LEISTUNG ' + Math.round(p * 100) + ' %');
}
function stepPower(dir) {
  const i = POWER_STEPS.indexOf(state.power);
  const next = POWER_STEPS[Math.max(0, Math.min(POWER_STEPS.length - 1, (i < 0 ? 1 : i) + dir))];
  if (next !== state.power) setPower(next);
}
function toggleScifi() { state.scifi = !state.scifi; store.set('scifi', state.scifi); SFX.click(); updateMusic(); }
function toggleSound() { state.sound = !state.sound; store.set('sound', state.sound); SFX.click(); updateMusic(); updateMotorSound(); }

// ===== Motorgeräusch =====================================================
// motorsound.js (aus dem Simulator) rechnet den Ton selbst im Browser aus. Er hat
// einen eigenen Audio-Kanal neben Piepsern und Musik; ein eingebauter Begrenzer
// verhindert Übersteuern. In Videoaufnahmen landet er nicht: Der Pi nimmt nur
// das Kamerabild auf, und die iPad-Aufnahme enthält ebenfalls keinen Ton.
const motorSound = window.ROVMotorSound
  ? new window.ROVMotorSound({ volume: state.motorVolume, enabled: state.sound && state.motorSound })
  : null;
// Ein/Aus und Lautstärke übernehmen. Der Haupt-Schalter TON schaltet ihn mit stumm.
function updateMotorSound() {
  if (!motorSound) return;
  motorSound.enable(state.sound && state.motorSound);
  motorSound.volume(+state.motorVolume);
  if (state.sound && state.motorSound) motorSound.unlock();
}
// Safari gibt Ton erst nach einer Berührung frei (der Controller zählt nicht).
// unlock() kostet nichts: bei jeder Berührung aufrufen, das weckt den Ton auch
// nach einem Anruf oder App-Wechsel wieder.
// Gleiches gilt für Piepser und Musik: Wurde per Controller-Taste gestartet, gab
// es bisher nie Ton, weil der Audio-Kanal nur beim Antippen des Startbildschirms
// entstand. Jetzt richtet jede Berührung ihn ein (bzw. weckt ihn wieder).
function unlockAudio() {
  if (!state.booted) return;               // Startbildschirm erledigt das selbst
  const was = audio && audio.state === 'running';
  initAudio();
  motorSound?.unlock();
  if (!was && audio) updateMusic();        // SciFi-Musik nachholen, falls sie fehlte
}
for (const ev of ['pointerup', 'click']) document.addEventListener(ev, unlockAudio, true);
// Bei jedem Bild: dieselben Werte, die an den Pi gehen. Gesperrt oder Verbindung
// weg -> Nullen (still). Vorher mit der Drosselung malnehmen: «Tisch» klingt
// leiser als «Voll». Im Aufbau «Tisch · 1» nur der Schub (dort läuft nur er).
// «Tiefe halten» macht absichtlich keinen Ton.
const THROTTLE_US = { tisch: 200, see: 350, voll: 500 };
let musicDucked = false;
function feedMotorSound() {
  if (!motorSound) return;
  const live = state.armed && linkAlive();
  const k = (THROTTLE_US[state.throttle] || 200) / 500;
  const a = state.axes, tisch = state.drive?.mode !== 'rov';
  const v = live
    ? { surge: a.surge * k, yaw: tisch ? 0 : a.yaw * k, heave: tisch ? 0 : a.heave * k }
    : { surge: 0, yaw: 0, heave: 0 };
  motorSound.set(v);
  // Musik (SciFi-Schleife) leiser, solange ein Motorton klingt, danach sanft zurück
  const busy = state.motorSound && state.sound && Math.max(Math.abs(v.surge), Math.abs(v.yaw), Math.abs(v.heave)) > 0.02;
  if (busy !== musicDucked && musicDuck) {
    musicDucked = busy;
    musicDuck.gain.setTargetAtTime(busy ? MUSIC_DUCK : 1, audio.currentTime, busy ? 0.15 : 0.8);
  }
}

// Fokus: Wunsch an den Pi schicken. Die Antwort kommt in onFocusReply().
function setFocus(preset, point) {
  if (state.focusBusy || (preset === state.focus && preset !== 'point')) return;
  if (preset === 'point' && !point) { toast('TIPPE AUFS BILD, UM DORT SCHARFZUSTELLEN'); return; }
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
  state.focusBusy = preset;
  send(point ? { focus: preset, point } : { focus: preset }); SFX.click();
  toast(preset === 'point' ? 'FOKUS WIRD AUF PUNKT EINGESTELLT' : 'FOKUS: ' + FOCUS_LABEL[preset]);
}

// ----- Fokus per Tipp aufs Bild -----
// Tipp ins Livebild: Die Kamera stellt auf diese Stelle scharf (Autofokus nur
// in einem kleinen Feld dort). Ein Rahmen zeigt die Stelle; er wird grün,
// sobald der Pi umgestellt hat. Bild ist dabei kurz (ca. 1–3 s) weg.
function focusAt(ev) {
  if (!state.booted || state.settingsOpen || state.focusBusy) return;
  const r = $('stage').getBoundingClientRect();
  let x = (ev.clientX - r.left) / r.width, y = (ev.clientY - r.top) / r.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  // Marker an der getippten Stelle zeigen
  const m = $('focusmark');
  m.style.left = (x * 100) + '%'; m.style.top = (y * 100) + '%';
  m.className = ''; void m.offsetWidth; m.className = 'go';
  // Bildschirm-Stelle -> Stelle im Kamerabild: Stabilisierung (Zoom/Verschiebung)
  // und Drehung rückgängig machen
  const z = stabilizer.zoom || 1;
  x = 0.5 + ((x - 0.5) / z) - stabilizer.offset.x / r.width;
  y = 0.5 + ((y - 0.5) / z) - stabilizer.offset.y / r.height;
  if (state.rot180) { x = 1 - x; y = 1 - y; }
  setFocus('point', [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]);
}
// Nur ein kurzer, ruhiger Tipp direkt aufs Bild zählt. Nicht gezählt werden:
// Tipps auf Knöpfe/Felder im Bild, langes Halten (z.B. Antrieb freigeben – dort
// verschwindet das Feld unter dem Finger, und das Loslassen landet sonst aufs
// Bild) und Wischbewegungen.
const TAP_MAX_MS = 450, TAP_MAX_MOVE = 12;
const ON_CONTROL = 'button, #leakbar, #arm, #armbar, #gallery, #powerbtns';
let tapStart = null;   // { t, x, y } beim Aufsetzen des Fingers, null = kein gültiger Start
$('stage').addEventListener('pointerdown', (ev) => {
  tapStart = ev.target.closest(ON_CONTROL) ? null : { t: performance.now(), x: ev.clientX, y: ev.clientY };
});
$('stage').addEventListener('click', (ev) => {
  const s = tapStart; tapStart = null;
  if (!s || ev.target.closest(ON_CONTROL)) return;
  if (performance.now() - s.t > TAP_MAX_MS) return;                            // zu lange gehalten
  if (Math.hypot(ev.clientX - s.x, ev.clientY - s.y) > TAP_MAX_MOVE) return;   // gewischt
  focusAt(ev);
});
function onFocusReply(msg) {
  state.focusBusy = false;
  if (msg.ok) {
    state.focus = msg.focus;
    if (msg.focus === 'point') $('focusmark').className = 'go done';   // Rahmen grün
    // MediaMTX startet die Kamera dafür neu -> Video nach kurzer Pause neu holen
    setTimeout(() => link.start(), 1200);
  } else {
    $('focusmark').className = '';
    toast('FOKUS FEHLER: ' + (msg.error || '?').toUpperCase());
    SFX.alarm();
  }
}
// ----- Aufnahme -----
// Zwei Möglichkeiten, wählbar in den Einstellungen (AUFNAHME AUF):
//   Pi:   MediaMTX speichert den Kamerastrom 1:1 auf der SD-Karte (~/recordings).
//   iPad: recorder.js nimmt das Bild so auf, wie es angezeigt wird (gedreht,
//         stabilisiert). Nach dem Stoppen erscheint «IN FOTOS SICHERN».
//   Beides gleichzeitig geht auch.
const localRec = new LocalRecorder(video, () => ({
  rot180: state.rot180, zoom: stabilizer.zoom, ox: stabilizer.offset.x, oy: stabilizer.offset.y,
}));
const isRecording = () => state.recording || localRec.recording;

function toggleRecord() {
  if (state.recBusy) return;
  if (isRecording()) {                       // läuft etwas -> alles stoppen
    if (state.recording) { state.recBusy = true; send({ record: false }); }
    if (localRec.recording) stopLocal();
    return;
  }
  const onPi = state.recMode !== 'ipad', onPad = state.recMode !== 'pi';
  if (onPi && !linkAlive()) { toast('KEINE VERBINDUNG'); SFX.alarm(); return; }
  if (onPad && !LocalRecorder.supported()) { toast('IPAD KANN NICHT AUFNEHMEN'); SFX.alarm(); return; }
  state.recStart = performance.now();
  if (onPi) { state.recBusy = true; send({ record: true }); }
  if (onPad) {
    localRec.start();
    if (!onPi) { SFX.recOn(); toast('AUFNAHME LÄUFT (IPAD)'); }
  }
}
function onRecordReply(msg) {
  state.recBusy = false;
  if (!msg.ok) { toast('AUFNAHME FEHLER'); SFX.alarm(); return; }
  state.recording = msg.recording;
  if (msg.recording) { SFX.recOn(); toast(localRec.recording ? 'AUFNAHME LÄUFT (PI + IPAD)' : 'AUFNAHME LÄUFT'); }
  else { SFX.recOff(); toast('AUFNAHME GESPEICHERT'); }
}
async function stopLocal() {
  const file = await localRec.stop();
  if (!state.recording) SFX.recOff();
  if (file && file.size) addPending(file);
}
// ----- Galerie (iPad-Fotos/-Videos) -----
// Neue iPad-Dateien erscheinen als Vorschaubild in der Leiste unten im Bild.
// Antippen: gross ansehen, SICHERN (-> Fotos) oder VERWERFEN. Siehe gallery.js.
const gallery = new Gallery({
  strip: $('gallery'), viewer: $('viewer'), media: $('viewer-media'), info: $('viewer-info'),
  save: $('v-save'), drop: $('v-drop'), prev: $('v-prev'), next: $('v-next'), close: $('v-close'),
}, { click: () => SFX.click(), toast });
const addPending = (file) => gallery.add(file);

// ----- Galerie der Dateien auf dem Pi (Knopf unten rechts) -----
const piFiles = new PiFiles({
  overlay: $('files'), grid: $('files-grid'), title: $('files-title'), media: $('files-media'),
  info: $('files-info'), save: $('f-save'), del: $('f-del'), prev: $('f-prev'), next: $('f-next'),
  back: $('f-back'), close: $('f-close'), delAll: $('f-delall'),
}, { click: () => SFX.click(), toast });

// Dateien auf die SD-Karte des Pi legen (ohne Nachfrage).
// Ins Fotos-Album des iPad darf eine Webseite nicht ungefragt speichern.
async function saveToPi(file) {
  const isImg = file.type.startsWith('image');
  state.uploading = (state.uploading || 0) + 1;
  if (!isImg) toast(`IPAD-VIDEO WIRD GESPEICHERT · ${(file.size / 1e6).toFixed(0)} MB`);
  try {
    const res = await fetch('/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file });
    if (!res.ok) throw new Error(res.status);
    toast(isImg ? 'FOTO GESPEICHERT (PI)' : 'IPAD-VIDEO GESPEICHERT (PI)');
  } catch (e) {
    toast('SPEICHERN FEHLGESCHLAGEN'); SFX.alarm();
  } finally {
    state.uploading--;
  }
}

// ----- Foto -----
//   schnell: das aktuelle Videobild (1920 × 1080) direkt auf dem iPad, ohne Unterbruch,
//            so wie angezeigt (gedreht, stabilisiert). Danach «IN FOTOS SICHERN».
//   voll:    der Pi hält das Video kurz an und macht ein Foto mit 4608 × 2592 Pixeln.
//            Landet auf der SD-Karte in ~/photos. Livebild ca. 4 s weg.
function flash() {
  $('flash').classList.remove('go'); void $('flash').offsetWidth;   // Animation neu starten
  $('flash').classList.add('go');
  SFX.shutter();
}
// Aktuelles Videobild als JPEG-Datei, so wie es angezeigt wird (gedreht, stabilisiert)
function snapshot() {
  return new Promise((resolve) => {
    const w = video.videoWidth, h = video.videoHeight;
    if (!w) return resolve(null);
    const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = c.getContext('2d');
    const k = w / (video.clientWidth || w);
    ctx.translate(w / 2, h / 2);
    if (state.rot180) ctx.rotate(Math.PI);
    ctx.scale(stabilizer.zoom, stabilizer.zoom);
    ctx.translate(stabilizer.offset.x * k, stabilizer.offset.y * k);
    ctx.drawImage(video, -w / 2, -h / 2, w, h);
    c.toBlob((blob) => resolve(new File([blob], stamp('foto', 'jpg'), { type: 'image/jpeg' })), 'image/jpeg', 0.92);
  });
}
// Dateiname mit Datum und Uhrzeit, z.B. foto_2026-12-13_14-05-00.jpg
function stamp(prefix, ext) {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${prefix}_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.${ext}`;
}

// Foto. «SPEICHERN AUF» (Einstellungen) gilt wie beim Video:
//   PI:    je nach FOTO-Einstellung volle Auflösung vom Pi oder das Videobild, auf die SD-Karte
//   IPAD:  das Videobild, danach die Frage «Sichern» fürs iPad
//   BEIDE: beides
async function takePhoto() {
  if (state.photoBusy) return;
  const toPi = state.recMode !== 'ipad', toPad = state.recMode !== 'pi';
  let full = toPi && state.photoMode === 'voll';
  if (full && state.recording) { toast('WÄHREND AUFNAHME: SCHNELLES FOTO'); full = false; }
  if (full && !linkAlive()) { toast('KEINE VERBINDUNG'); SFX.alarm(); return; }
  flash();
  // Erst das Videobild festhalten (bevor der Pi für das volle Foto das Video anhält)
  const snap = (toPad || (toPi && !full)) ? await snapshot() : null;
  if (toPad && snap) addPending(snap);
  if (toPi && !full && snap) saveToPi(snap);
  if (full) {
    state.photoBusy = true;
    send({ photo: { rot180: state.rot180 } });
    toast('FOTO WIRD AUFGENOMMEN …');
  }
}
function onPhotoReply(msg) {
  state.photoBusy = false;
  if (msg.ok) toast('FOTO GESPEICHERT · 4608×2592');
  else { toast('FOTO FEHLER'); SFX.alarm(); }
  setTimeout(() => link.start(), 600);   // Video nach dem Unterbruch sofort neu holen
}

// ----- Video-Auflösung (Einstellungen) -----
// Der Pi stellt um und merkt sich die Wahl. Die Kamera startet dafür neu
// (1–3 s kein Bild), danach holt die Seite das Video selbst neu.
function setVideoMode(mode) {
  if (state.videoBusy || mode === state.videoMode) return;
  if (state.recording) { toast('NICHT WÄHREND DER AUFNAHME'); SFX.alarm(); return; }
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
  state.videoBusy = mode; SFX.click();
  send({ video: mode });
  toast('VIDEO WIRD UMGESTELLT …');
}
function onVideoReply(msg) {
  state.videoBusy = false;
  if (msg.ok) { state.videoMode = msg.video; setTimeout(() => link.start(), 1500); toast('VIDEO: ' + msg.video.replace('p', ' @ ')); }
  else { toast('VIDEO FEHLER'); SFX.alarm(); }
}

// ----- Pi ausschalten -----
// Erster Tipp: «WIRKLICH AUSSCHALTEN?» (4 s), zweiter Tipp: der Pi fährt herunter.
// Danach zeigt die Seite «PI IST AUS» – nach ca. 20 s darf man den Strom trennen.
let offArmed = false, offTimer = null;
function resetOff() { offArmed = false; clearTimeout(offTimer); $('b-off').textContent = 'PI AUSSCHALTEN'; $('b-off').classList.remove('armed'); }
function shutdownPi() {
  if (state.armed) return;                       // nur bei gesperrtem Antrieb
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
  if (!offArmed) {
    offArmed = true; SFX.click();
    $('b-off').textContent = 'WIRKLICH AUSSCHALTEN?';
    $('b-off').classList.add('armed');
    offTimer = setTimeout(resetOff, 4000);
    return;
  }
  resetOff();
  send({ shutdown: true });
  // Sofort den Bildschirm «PI WIRD AUSGESCHALTET» zeigen, mit Countdown
  state.shutdown = true;
  SFX.disarm();
  $('offscreen').classList.add('show');
  const OFF_S = 20;                              // so lange braucht der Pi sicher zum Herunterfahren
  const t0 = performance.now();
  const tick = () => {
    if (!state.shutdown) return;                  // abgebrochen (z.B. keine Erlaubnis)
    const left = Math.max(0, OFF_S - Math.floor((performance.now() - t0) / 1000));
    $('off-count').textContent = left ? `NOCH ${left} S – STROM NOCH NICHT TRENNEN` : 'DER STROM DARF JETZT WEG';
    $('off-title').textContent = left ? 'PI WIRD AUSGESCHALTET' : 'PI IST AUS';
    $('offscreen').classList.toggle('done', !left);
    if (left) setTimeout(tick, 250);
  };
  tick();
}
function onShutdownReply(msg) {
  if (msg.ok) return;
  // Hat nicht geklappt: Bildschirm wieder weg, Grund anzeigen
  state.shutdown = false;
  $('offscreen').classList.remove('show');
  toast(msg.error === 'antrieb aktiv' ? 'ANDERES GERÄT FÄHRT GERADE' : 'AUSSCHALTEN NICHT ERLAUBT – SUDO-REGEL FEHLT'); SFX.alarm();
}

// ----- Pi neu starten -----
// Wie Ausschalten: erster Tipp fragt nach, zweiter startet neu. Danach zeigt die
// Seite «PI STARTET NEU», bis der Pi wieder antwortet, und lädt sich dann neu.
let rebootArmed = false, rebootTimer = null;
function resetReboot() { rebootArmed = false; clearTimeout(rebootTimer); $('b-reboot').textContent = 'PI NEU STARTEN'; $('b-reboot').classList.remove('armed'); }
function rebootPi() {
  if (state.armed) return;                       // nur bei gesperrtem Antrieb
  if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
  if (!rebootArmed) {
    rebootArmed = true; SFX.click();
    $('b-reboot').textContent = 'WIRKLICH NEU STARTEN?';
    $('b-reboot').classList.add('armed');
    rebootTimer = setTimeout(resetReboot, 4000);
    return;
  }
  resetReboot();
  send({ reboot: true });
  state.rebooting = performance.now();          // ab jetzt kein Alarm, kein «ROV wird gesucht»
  $('rebootscreen').classList.add('show');       // bewusst ohne Piepser
}
function onRebootReply(msg) {
  if (msg.ok) return;
  state.rebooting = 0;
  $('rebootscreen').classList.remove('show');
  toast(msg.error === 'antrieb aktiv' ? 'ANDERES GERÄT FÄHRT GERADE' : 'NEUSTART NICHT ERLAUBT – SUDO-REGEL FEHLT'); SFX.alarm();
}

// Zeit als 00:01:23 (Stunden:Minuten:Sekunden)
const hms = (s) => [s / 3600, (s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, '0')).join(':');

// Steuerkreuz: eine Stufe näher (+1) oder weiter weg (-1). Von AUTO aus geht's bei 2 m los.
function stepFocus(dir) {
  const i = FOCUS_ORDER.indexOf(state.focus);
  const next = i < 0 ? 1 : Math.max(0, Math.min(FOCUS_ORDER.length - 1, i + dir));
  setFocus(FOCUS_ORDER[next]);
}

// Controller kurz vibrieren lassen (wenn Safari das kann; sonst passiert nichts)
function rumble(strength, ms) {
  const pad = currentPad();
  pad?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: strength, weakMagnitude: strength })
    .catch(() => {});
}

// Knöpfe auf dem Bildschirm mit den Aktionen verbinden
$('b-stab').onclick = toggleStab;
$('b-rec').onclick = toggleRecord;
$('b-off').onclick = shutdownPi;
$('b-reboot').onclick = rebootPi;
$('b-touch').onclick = toggleTouch;
$('b-scifi').onclick = toggleScifi;
$('b-files').onclick = () => { SFX.click(); piFiles.open(); };
$('b-photo').onclick = takePhoto;
// Box «MODUS TEST» antippen = Bedienseite neu laden (praktisch beim Entwickeln:
// holt die neuesten Dateien vom Pi). Vorher sicherheitshalber sperren.
$('c-test').onclick = () => { disarm(); location.reload(); };
// ----- Einstellungen (Zahnrad oben rechts) -----
// Jede Zeile im Fenster hat Knöpfe mit data-set="power" (o.ä.) und data-val="0.5".
// Ein Tipp speichert den Wert und wendet ihn sofort an.
function applySetting(key, val) {
  if (key === 'power') return setPower(+val);
  if (key === 'videoMode') return setVideoMode(val);
  if (key === 'leak') return calibrateLeak();
  // Drosselung: gilt auf dem Pi (der prüft auch, dass kein Motor läuft)
  if (key === 'throttle') {
    if (state.armed) { toast('ERST ANTRIEB SPERREN'); SFX.alarm(); return; }
    if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
    SFX.click(); send({ throttle: val }); return;
  }   // wird auf dem Pi gespeichert, nicht im iPad
  // Antrieb (Aufbau, Tiefe halten, Richtungen): gilt und wird gemerkt auf dem Pi.
  // Aufbau und Richtungen nur bei gesperrtem Antrieb (der Pi prüft das nochmals).
  if (key.startsWith('drive.')) {
    const [, what, name] = key.split('.');
    if (!linkAlive()) { toast('KEINE VERBINDUNG'); return; }
    if (state.armed && (what === 'mode' || what === 'dir' || what === 'yaw_dir')) { toast('ERST ANTRIEB SPERREN'); SFX.alarm(); return; }
    const value = what === 'mode' ? val : what === 'hold' ? val === 'true' : +val;
    SFX.click(); send({ drive: what === 'dir' ? { dir: [name, value] } : { [what]: value } }); return;
  }
  // Ein/Aus-Zeilen: nur umschalten, wenn sich etwas ändert (nutzt die bekannten Funktionen)
  const toggles = { rot180: toggleRot, scifi: toggleScifi, sound: toggleSound, touch: toggleTouch };
  if (toggles[key]) { if (String(state[key]) !== val) toggles[key](); return; }
  // Stärke der Stabilisierung (ein/aus macht der Knopf STAB unten)
  if (key === 'motorSound') { state.motorSound = val === 'true'; store.set('motorSound', state.motorSound); SFX.click(); updateMotorSound(); return; }
  if (key === 'motorVolume') { state.motorVolume = +val; store.set('motorVolume', state.motorVolume); SFX.click(); updateMotorSound(); return; }
  // Ersatzbild statt Kamera (nur Anzeige auf diesem iPad, gemerkt)
  if (key === 'ersatz') {
    // Das Laden der Simulation bremst die Seite kurz, darum nur bei gesperrtem Antrieb
    if (state.armed && val === 'true' && !sim) { toast('ERST ANTRIEB SPERREN'); SFX.alarm(); return; }
    // Beim Ausschalten sperren: sonst liefe ein noch gehaltener Stick gleich echt los
    if (val === 'false' && state.armed) disarm('SIMULATION AUS · ANTRIEB GESPERRT');
    send({ sim: val === 'true' });
    state.ersatz = val === 'true'; store.set('ersatz', state.ersatz); SFX.click();
    // Der Pi hält alle Motoren auf Stopp, solange die Simulation läuft
    if (state.armed && !state.ersatz) { /* schon oben gesperrt */ } else toast(state.ersatz ? 'SIMULATION AN · MOTOREN AUS' : 'LIVEBILD');
    return;
  }
  if (key === 'stabLevel') { state.stabLevel = val; store.set('stabLevel', val); stabilizer.setLevel(val); SFX.click(); return; }
  state[key] = val; store.set(key, val); SFX.click();
}
// Was ist in einer Zeile gerade gewählt? (für das Leuchten der Knöpfe)
function settingValue(key) {
  if (key.startsWith('drive.')) {
    if (!state.drive) return '';
    const [, what, name] = key.split('.');
    return String(what === 'dir' ? state.drive.dirs?.[name] : state.drive[what]);
  }
  return String(state[key]);
}
// Reiter wechseln
function showTab(tab) {
  state.settingsTab = tab;
  document.querySelectorAll('#settings .tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('#settings .row').forEach((r) => r.classList.toggle('hidden', r.dataset.tab !== tab));
}
document.querySelectorAll('#settings .tabs button').forEach((b) => { b.onclick = () => {
  showTab(b.dataset.tab); SFX.click();
  selRow = settingRows.findIndex((r) => r.dataset.tab === b.dataset.tab);   // Auswahl in den neuen Reiter
  selVal = Math.max(0, rowButtons().findIndex((x) => x.classList.contains('on')));
}; });
// «?» blendet die Erklärung der Zeile ein/aus
document.querySelectorAll('#settings .q').forEach((q) => { q.onclick = () => q.closest('.row').classList.toggle('open'); });
showTab('steuerung');

// Bedienung mit dem Controller, solange das Fenster offen ist:
// linker Stick (oder Steuerkreuz) ▲▼ wählt die Zeile (über alle Reiter hinweg),
// ◀▶ setzt den Rahmen (Cursor) auf einen Wert, ✕ übernimmt ihn.
const settingRows = [...document.querySelectorAll('#settings .row')];
let selRow = 0, selVal = 0;
const rowButtons = () => [...settingRows[selRow].querySelectorAll('[data-set]')];
// ▲▼ bleibt im aktuellen Reiter. Am oberen/unteren Ende: dumpfer Ton statt weiter.
function moveRow(dir) {
  const rows = settingRows.map((r, i) => i).filter((i) => settingRows[i].dataset.tab === state.settingsTab);
  const pos = rows.indexOf(selRow);
  const next = pos < 0 ? rows[0] : rows[pos + dir];
  if (next === undefined) { SFX.edge(); return; }
  selRow = next; SFX.click();
  // Cursor auf den Wert setzen, der in dieser Zeile gerade gilt
  selVal = Math.max(0, rowButtons().findIndex((b) => b.classList.contains('on')));
}
// ◀▶ ebenso: am Ende der Werte dumpfer Ton
function moveValue(dir) {
  const next = selVal + dir;
  if (next < 0 || next >= rowButtons().length) { SFX.edge(); return; }
  selVal = next; SFX.click();
}
// Reiter wechseln (L1/R1): springt in die erste Zeile des neuen Reiters
const TABS = ['steuerung', 'antrieb', 'bild', 'aufnahme', 'allgemein'];
function moveTab(dir) {
  const i = TABS.indexOf(state.settingsTab);
  const tab = TABS[(i + dir + TABS.length) % TABS.length];
  selRow = settingRows.findIndex((r) => r.dataset.tab === tab);
  showTab(tab); SFX.click();
  selVal = Math.max(0, rowButtons().findIndex((b) => b.classList.contains('on')));
}
function confirmValue() { const b = rowButtons()[selVal]; if (b) b.click(); }

// Linker Stick als «Steuerkreuz»: weit genug ausgelenkt = ein Schritt,
// bei gehaltenem Stick nach 0,4 s alle 0,15 s ein weiterer Schritt.
let stickDir = null, stickNext = 0;
function stickNav(x, y) {
  const dir = Math.abs(y) > 0.6 ? (y < 0 ? 'up' : 'down') : Math.abs(x) > 0.6 ? (x < 0 ? 'left' : 'right') : null;
  const now = performance.now();
  if (!dir) { stickDir = null; return; }
  if (dir === stickDir && now < stickNext) return;
  stickNext = now + (dir === stickDir ? 150 : 400);
  stickDir = dir;
  ({ up: () => moveRow(-1), down: () => moveRow(+1), left: () => moveValue(-1), right: () => moveValue(+1) })[dir]();
}
document.querySelectorAll('#settings [data-set]').forEach((b) => {
  b.onclick = () => applySetting(b.dataset.set, b.dataset.val);
});
const openSettings = (open) => { state.settingsOpen = open; SFX.click(); };
const toggleSettings = () => openSettings(!state.settingsOpen);
$('b-settings').onclick = () => openSettings(!state.settingsOpen);
// Tipp neben das Fenster (auf den dunklen Hintergrund) schliesst es auch
$('settings').addEventListener('pointerdown', (e) => { if (e.target.id === 'settings') openSettings(false); });
document.querySelectorAll('#focus button').forEach((b) => { b.onclick = () => setFocus(b.dataset.focus); });

// Sicherheit: Wechselt man die App oder sperrt das iPad, wird gesperrt.
document.addEventListener('visibilitychange', () => { if (document.hidden) disarm('SEITE IM HINTERGRUND'); });
window.addEventListener('gamepaddisconnected', () => { if (state.source === 'CONTROLLER') disarm('CONTROLLER GETRENNT'); });

// ===== Controller lesen ===================================================
const currentPad = () => [...(navigator.getGamepads ? navigator.getGamepads() : [])].find((p) => p && p.connected);
let prevButtons = [];   // Tastenzustand beim letzten Durchgang (für «gerade gedrückt»)

// Welche Taste löst was aus? Ausgelöst wird nur im Moment des Drückens,
// nicht solange sie gehalten wird.
const BUTTON_ACTIONS = {
  [BTN.OPTIONS]: toggleSettings,
  [BTN.SQUARE]: toggleStab,
  [BTN.CIRCLE]: () => setFocus('auto'),
  [BTN.CROSS]: () => ackLeak(),
  [BTN.UP]: () => stepFocus(+1),     // näher
  [BTN.DOWN]: () => stepFocus(-1),   // weiter weg
  [BTN.LEFT]: () => stepPower(-1),   // weniger Leistung
  [BTN.RIGHT]: () => stepPower(+1),  // mehr Leistung
  [BTN.L1]: toggleRecord,
  [BTN.R1]: takePhoto,
};

// Solange die Einstellungen offen sind, bekommen einige Tasten eine andere Aufgabe.
// △ (Antrieb) wirkt immer – Sicherheit geht vor (siehe armButton unten).
const SETTINGS_ACTIONS = {
  [BTN.OPTIONS]: toggleSettings,
  [BTN.CIRCLE]: () => openSettings(false),
  [BTN.CROSS]: confirmValue,
  [BTN.L1]: () => moveTab(-1),
  [BTN.R1]: () => moveTab(+1),
  [BTN.UP]: () => moveRow(-1),
  [BTN.DOWN]: () => moveRow(+1),
  [BTN.LEFT]: () => moveValue(-1),
  [BTN.RIGHT]: () => moveValue(+1),
};

function readPad() {
  const pad = currentPad();
  if (!pad) { prevButtons = []; return null; }
  const pressed = pad.buttons.map((b) => b.pressed);
  const actions = state.settingsOpen ? SETTINGS_ACTIONS : BUTTON_ACTIONS;
  for (const [i, action] of Object.entries(actions)) {
    if (pressed[i] && !prevButtons[i] && state.booted) action();
  }
  if (state.booted) armButton(pressed[BTN.TRIANGLE], prevButtons[BTN.TRIANGLE]);
  if (state.booted && state.settingsOpen) stickNav(pad.axes[0] || 0, pad.axes[1] || 0);
  prevButtons = pressed;
  // Welche Achse was steuert, entscheidet die Hauptschleife je nach STICK.layout.
  return { name: pad.id, lx: pad.axes[0] || 0, ly: pad.axes[1] || 0, rx: pad.axes[2] || 0, ry: pad.axes[3] || 0 };
}

// △ = Antrieb. Freigeben nur durch 1 Sekunde Halten (gegen versehentliches
// Drücken), Sperren dagegen sofort beim ersten Druck.
let crossDownAt = null;   // seit wann ✕ gehalten wird (null = nicht gedrückt)
function armButton(down, wasDown) {
  if (down && !wasDown) {                       // gerade gedrückt
    if (state.armed) { disarm(); crossDownAt = null; return; }
    crossDownAt = performance.now();
  }
  if (!down) { crossDownAt = null; $('arm').style.setProperty('--hold', 0); return; }
  if (crossDownAt !== null) {
    const p = Math.min(1, (performance.now() - crossDownAt) / HOLD_TO_ARM_MS);
    $('arm').style.setProperty('--hold', p);    // Füllbalken im Warnfeld zeigt den Fortschritt
    if (p >= 1) { crossDownAt = null; $('arm').style.setProperty('--hold', 0); arm(); }
  }
}

// Totzone mit sanftem Übergang: unter 12 % = 0, danach von 0 bis 100 % hochskaliert
// (sonst würde der Wert bei 12 % plötzlich von 0 auf 12 springen)
const dz = (v) => (Math.abs(v) < STICK.deadzone ? 0 : (v - Math.sign(v) * STICK.deadzone) / (1 - STICK.deadzone));
// Rechter Stick (Werte schon nach der Totzone): die kleinere der beiden Richtungen
// dämpfen, solange sie unter lockRatio der grösseren liegt (dann 0), darüber mit
// einer S-Kurve weich bis voll einblenden (kein Ruck beim Übergang).
// Beispiel: x 0.8 (drehen), y 0.2 (Daumen leicht schräg) -> y = 0, nur drehen.
function axisLock(x, y) {
  const big = Math.max(Math.abs(x), Math.abs(y));
  if (big === 0) return [0, 0];
  const ratio = Math.min(Math.abs(x), Math.abs(y)) / big;
  const t = Math.max(0, Math.min(1, (ratio - STICK.lockRatio) / STICK.lockSoft));
  const keep = t * t * (3 - 2 * t);
  return Math.abs(x) >= Math.abs(y) ? [x, y * keep] : [x * keep, y];
}
// Expo-Kurve: Mischung aus gerader Linie (v) und Kurve (v³). Kleine Ausschläge
// werden dadurch kleiner, der volle Ausschlag bleibt 100 %.
const expo = (v) => { const e = EXPO_STEPS[state.expo] ?? 0.5; return (1 - e) * v + e * v * v * v; };
// Ein Stick-Wert -> Fahrbefehl: Totzone, Expo, dann Höchstleistung
// (Totzone dz() wird vorher in der Hauptschleife angewendet)
const shape = (v) => expo(v) * state.power;

// ===== Touch-Joysticks ===================================================
// Ein Joystick folgt dem Finger innerhalb des Kreises. Loslassen = zurück auf 0.
class TouchStick {
  // verticalOnly = true: der Knopf bewegt sich nur hoch/runter (für Auf/Ab)
  constructor(el, verticalOnly = false) {
    this.el = el; this.knob = el.querySelector('b'); this.verticalOnly = verticalOnly;
    this.x = 0; this.y = 0; this.active = false; this.id = null;
    // Pointer-Events funktionieren für Finger, Stift und Maus gleich
    el.addEventListener('pointerdown', (e) => { this.id = e.pointerId; el.setPointerCapture(e.pointerId); this.active = true; this.move(e); });
    el.addEventListener('pointermove', (e) => { if (e.pointerId === this.id) this.move(e); });
    const end = (e) => { if (e.pointerId !== this.id) return; this.active = false; this.id = null; this.x = this.y = 0; this.draw(); };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  move(e) {
    const r = this.el.getBoundingClientRect();
    const radius = r.width / 2;
    // Abstand des Fingers zur Kreismitte, umgerechnet auf -1..+1
    let x = (e.clientX - (r.left + radius)) / radius;
    let y = (e.clientY - (r.top + radius)) / radius;
    const len = Math.hypot(x, y);
    if (len > 1) { x /= len; y /= len; }   // nicht über den Rand hinaus
    if (this.verticalOnly) { x = 0; y = Math.max(-1, Math.min(1, (e.clientY - (r.top + radius)) / radius)); }
    this.x = x; this.y = y; this.draw();
  }
  draw() { this.knob.style.transform = `translate(${this.x * 55}px, ${this.y * 55}px)`; }
}
// Touch-Sticks und Mini-Abbild oben passend zur Belegung einrichten:
// «klassisch»: links frei (Schub + Drehen), rechts nur hoch/runter (Auf/Ab)
// «neu»:       links nur hoch/runter (Schub), rechts frei (Drehen + Auf/Ab)
const NEW_LAYOUT = STICK.layout === 'neu';
const joyL = new TouchStick($('joyL'), NEW_LAYOUT);
const joyR = new TouchStick($('joyR'), !NEW_LAYOUT);
$('joyL').classList.toggle('vertical', NEW_LAYOUT);
$('joyR').classList.toggle('vertical', !NEW_LAYOUT);
$('stickL').classList.toggle('vertical', NEW_LAYOUT);
$('stickR').classList.toggle('vertical', !NEW_LAYOUT);
$('joyL').querySelector('span').textContent = NEW_LAYOUT ? 'SCHUB' : 'SCHUB / DREHEN';
$('joyR').querySelector('span').textContent = NEW_LAYOUT ? 'DREHEN / AUF · AB' : 'AUF / AB';

// Freigabe per Touch: Feld «ANTRIEB GESPERRT» in der Bildmitte 1 Sekunde halten.
// Sperren: das Feld «ANTRIEB AKTIV» in der unteren Leiste antippen (wirkt sofort).
(() => {
  const btn = $('arm');
  let start = null;
  const tick = () => {
    if (start === null) return;
    const p = Math.min(1, (performance.now() - start) / HOLD_TO_ARM_MS);
    btn.style.setProperty('--hold', p);
    if (p >= 1) { start = null; btn.style.setProperty('--hold', 0); arm(); return; }
    requestAnimationFrame(tick);
  };
  btn.addEventListener('pointerdown', () => {
    if (state.armed) return;
    start = performance.now(); requestAnimationFrame(tick);
  });
  const cancel = () => { start = null; btn.style.setProperty('--hold', 0); };
  btn.addEventListener('pointerup', cancel);
  btn.addEventListener('pointerleave', cancel);
  btn.addEventListener('pointercancel', cancel);
  $('armbar').addEventListener('pointerdown', () => disarm());
})();

// ===== Hauptschleife: Eingabe lesen und senden (20x pro Sekunde) ==========
setInterval(() => {
  const pad = readPad();
  // Controller weg: sperren, bevor weiter unten die Touch-Sticks übernehmen
  if (!pad && state.source === 'CONTROLLER') disarm('CONTROLLER GETRENNT');

  // Woher kommen die Werte? Liegt gerade ein Finger auf einem Touch-Stick,
  // gilt Touch (auch wenn ein Controller verbunden ist). Sonst der Controller,
  // sonst die (losgelassenen) Touch-Sticks, wenn TOUCH eingeschaltet ist.
  const touchVals = { lx: joyL.x, ly: joyL.y, rx: joyR.x, ry: joyR.y };
  const touching = state.touch && (joyL.active || joyR.active);
  let s = { lx: 0, ly: 0, rx: 0, ry: 0 };
  if (touching) { s = touchVals; state.source = 'TOUCH'; }
  else if (pad) {
    // Bei offenen Einstellungen steuert der linke Stick das Menü, nicht das ROV
    s = state.settingsOpen ? { lx: 0, ly: 0, rx: 0, ry: 0 } : pad;
    state.source = 'CONTROLLER'; state.padName = pad.name;
  }
  else if (state.touch) { s = touchVals; state.source = 'TOUCH'; }
  else state.source = null;
  state.sticks = s;

  // Keine Eingabe mehr oder Verbindung tot -> sperren
  if (state.armed && (!state.source || !linkAlive())) disarm(!state.source ? 'KEINE EINGABE' : 'VERBINDUNG WEG');

  // Sticks -> Fahrbefehle. Minus bei ly/ry: Stick nach vorne liefert -1, wir wollen +1.
  let cmd;
  if (NEW_LAYOUT) {
    const [rx, ry] = axisLock(dz(s.rx), dz(s.ry));   // Totzone zuerst, dann Nebenrichtung dämpfen
    cmd = { surge: -shape(dz(s.ly)), yaw: shape(rx), heave: -shape(ry) };
  } else {
    cmd = { surge: -shape(dz(s.ly)), yaw: shape(dz(s.lx)), heave: -shape(dz(s.ry)) };
  }
  state.axes = state.armed ? cmd : { surge: 0, yaw: 0, heave: 0 };   // gesperrt -> immer 0
  state.preview = cmd;   // was gesendet würde – für die Anzeige, auch wenn gesperrt

  // Senden. m1 = Schub, damit der Tischtest mit einem Motor weiter klappt.
  // Ohne Eingabe wird nichts gesendet -> der Pi stoppt nach 0,5 s von selbst.
  // armed sagt dem Pi, ob der Antrieb scharf ist: Nur dann darf «Tiefe halten» drücken.
  // sim: Simulation läuft -> der Pi lässt alle Motoren auf Stopp (doppelte Sicherung,
  // zusätzlich zur Meldung beim Umschalten).
  if (state.source) send({ m1: state.axes.surge, ...state.axes, armed: state.armed, sim: state.ersatz });
  // Pi kennt den Simulations-Zustand nicht (z.B. nach Neuladen oder Server-Neustart): melden
  if (state.telemetry && state.telemetry.sim !== undefined && state.telemetry.sim !== state.ersatz) send({ sim: state.ersatz });
}, 1000 / SEND_HZ);

// Kurztext für Aufbau-Anzeige und Meldungen, z.B. «ROV · HALTEN 40»
function driveText() {
  const d = state.drive;
  if (!d) return '--';
  return d.mode === 'rov' ? 'ROV' + (d.hold ? ' · HALTEN ' + d.hold_us : '') : 'TISCH';
}

// Ersatzbild: der 3D-See aus dem Simulator, gesteuert mit den gleichen Fahrbefehlen,
// die auch an den Pi gehen. Wird erst beim Einschalten geladen (sim/simulation.js).
// Kann das Gerät kein 3D, läuft stattdessen die Filmschleife ersatz.mp4.
const SIM_LIMIT_US = { tisch: 200, see: 350, voll: 500 };   // wie THROTTLE_STEPS in server.py
let sim = null, simLoad = null, simFailed = false;
function simCommand() {
  const d = state.drive || {};
  return { ...state.axes, armed: state.armed, limit: SIM_LIMIT_US[state.throttle] || SIM_LIMIT_US.tisch,
           holdUs: d.hold ? d.hold_us : 0 };
}
function syncErsatz() {
  const film = $('ersatz'), filmOn = state.ersatz && simFailed;
  if (state.ersatz && !simLoad) {
    simLoad = import('./sim/simulation.js')
      .then((m) => m.startSimulation($('sim'), simCommand))
      .then((s) => { sim = s; })
      .catch((e) => { console.warn('Simulation:', e); simFailed = true; });
  }
  if (sim) {
    if (state.ersatz && !$('sim').classList.contains('show')) sim.reset();   // beim Einschalten zurück zum Steg
    sim.run(state.ersatz);
  }
  $('sim').classList.toggle('show', state.ersatz && !!sim);
  film.classList.toggle('show', filmOn);
  // Bestätigt der Pi die Sperre, steht «MOTOREN AUS»; sonst (noch) «KEIN LIVEBILD»
  $('ersatz-tag').textContent = (filmOn ? 'ERSATZBILD' : sim ? 'SIMULATION' : 'SIMULATION WIRD GELADEN')
    + (state.telemetry?.sim ? ' · MOTOREN AUS' : ' · KEIN LIVEBILD');
  $('v-ersatz').textContent = filmOn ? 'ERSATZ' : 'SIM';
  if (filmOn) {
    if (!film.getAttribute('src')) film.src = film.dataset.src;
    if (film.paused) film.play().catch(() => {});   // Safari: läuft stumm auch ohne Berührung
  } else if (!film.paused) film.pause();
}

// ===== Anzeigen zeichnen (so oft der Bildschirm neu malt) =================
function chip(id, text, level) {   // level: '' | 'warn' | 'bad'
  $('v-' + id).textContent = text;
  $('c-' + id).className = 'chip ' + (level || '');
}
let alarmWas = false, lastAlarmBeep = 0;

function render() {
  const t = state.telemetry || {};
  const alive = linkAlive();

  // Obere Leiste
  // LINK = Antwortzeit des Pi in Millisekunden (iPad -> Pi -> iPad). Führende
  // Nullen, damit die Anzeige nicht springt (z.B. 008 MS, 042 MS).
  const pad3 = (n) => String(Math.min(999, Math.round(n))).padStart(3, '0');
  chip('link', alive ? (state.rtt != null ? pad3(state.rtt) + ' MS' : 'OK') : 'AUS',
       !alive ? 'bad' : state.rtt > 100 ? 'warn' : '');
  const vs = link.stats;
  chip('vid', link.state === 'ok'
    ? `${String(vs.fps || 0).padStart(2, '0')}FPS ${((vs.kbps || 0) / 1000).toFixed(1).padStart(4, '0')}M` : link.state.toUpperCase(),
       link.state !== 'ok' ? 'bad' : vs.fps < 20 ? 'warn' : '');
  chip('temp', t.cpu_temp != null ? t.cpu_temp.toFixed(0) + ' °C' : '--',
       t.cpu_temp > 80 ? 'bad' : t.cpu_temp > 70 ? 'warn' : '');
  const pw = t.power;
  chip('pwr', !pw ? '--' : pw.now ? 'ZU TIEF' : pw.since_boot ? 'WAR TIEF' : 'OK',
       pw && pw.now ? 'bad' : pw && pw.since_boot ? 'warn' : '');

  // Tiefe und Wassertemperatur (noch ohne Sensor)
  // Tiefe und Wassertemperatur (noch ohne Sensor: «--», blass)
  // Bei laufender Simulation: Tiefe aus der Simulation, gelb, damit sie niemand für echt hält
  if (state.ersatz && sim) chip('depth', sim.depth.toFixed(1) + ' M', 'warn');
  else chip('depth', t.depth_m != null ? t.depth_m.toFixed(1) + ' M' : '--.- M', t.depth_m == null ? 'off' : '');
  chip('water', t.water_temp != null ? t.water_temp.toFixed(1) + ' °C' : '--.- °C', t.water_temp == null ? 'off' : '');

  renderLeak(alive);   // Lecksensor: Anzeige oben, Warnung und Alarm im Bild

  // Antriebsbalken. Gesperrt: blass zeigen, was der Stick *würde* (es geht nichts an die Motoren).
  for (const el of document.querySelectorAll('.bar')) {
    const v = (state.armed ? state.axes : state.preview || state.axes)[el.dataset.axis];
    el.classList.toggle('preview', !state.armed);
    const fill = el.querySelector('i');
    fill.style.left = (v >= 0 ? 50 : 50 + v * 50) + '%';
    fill.style.width = Math.abs(v) * 50 + '%';
    el.querySelector('.pct').textContent = Math.round(v * 100);
    el.classList.toggle('hot', Math.abs(v) > 0.8);
  }
  // Woher kommen die Befehle? Gelb, wenn weder Controller noch Touch da ist.
  // Stick-Feld links oben: die beiden Sticks als kleine Kreise (rechts nur
  // senkrecht = Höhe). Gelber Rahmen, wenn weder Controller noch Touch da ist.
  $('c-sticks').className = 'chip sticks' + (state.source ? '' : ' warn');
  const st = state.sticks;
  $('stickL').firstElementChild.style.transform = `translate(${NEW_LAYOUT ? 0 : st.lx * 9}px, ${st.ly * 9}px)`;
  $('stickR').firstElementChild.style.transform = `translate(${NEW_LAYOUT ? st.rx * 9 : 0}px, ${st.ry * 9}px)`;

  // Freigabe-Feld
  // Gesperrt: grosse Warnung in der Bildmitte. Frei: Feld in der unteren Leiste.
  $('armbar').classList.toggle('show', state.armed);

  // Aufnahme: Knopf unten Mitte und (mit SCIFI) Anzeige im Bild wie bei einer Filmkamera
  const recOn = isRecording();
  const recSec = recOn ? Math.max(0, (performance.now() - state.recStart) / 1000) : 0;
  $('b-rec').classList.toggle('on', recOn);
  $('b-rec').classList.toggle('busy', state.recBusy);
  // Während der Aufnahme nur der blinkende Punkt und die Zeit (Tipp = stoppen)
  $('rec-label').textContent = recOn ? '' : 'REC';
  $('rec-label').style.display = recOn ? 'none' : '';
  // Neben REC: während der Aufnahme die Zeit, sonst die passende Controller-Taste
  $('rec-time').textContent = recOn ? hms(recSec) : '';
  $('rec-key').style.display = recOn ? 'none' : '';
  // Zeilen unter REC und Foto: Ziel und Qualität
  // Video-Stufe kompakt: «1080p30» -> «1080 @ 30» (Pixelhöhe @ Bilder pro Sekunde)
  const vm = state.videoMode ? state.videoMode.replace('p', ' @ ') : '';
  const recWhere = { pi: 'PI', ipad: 'IPAD', both: 'BEIDE' }[state.recMode];
  // Zwei Zeilen neben den Knöpfen: oben wohin, unten welche Qualität
  const setSide = (id, where, quality) => {
    const el = $(id);
    el.firstElementChild.textContent = where;
    el.lastElementChild.textContent = quality;
  };
  setSide('rec-cap', recWhere, vm);
  const photoFull = state.recMode !== 'ipad' && state.photoMode === 'voll' && !state.recording;
  setSide('photo-cap', recWhere, photoFull ? '4608×2592' : `${video.videoWidth || 1920}×${video.videoHeight || 1080}`);
  $('recosd').classList.toggle('show', recOn && state.scifi);
  $('b-photo').classList.toggle('busy', state.photoBusy);
  // Zeitcode mit Einzelbildern (30 pro Sekunde), wie auf einem Film-Monitor
  $('recosd-tc').textContent = hms(recSec) + ':' + String(Math.floor((recSec % 1) * 30)).padStart(2, '0');
  // Nach 3 Sekunden ganz ausblenden (fängt dann keine Tipps mehr). Sperren:
  // mit Controller △, mit Touch den Knopf TOUCH ausschalten.
  $('armbar').classList.toggle('faded', state.armed && performance.now() - state.armedAt > ARMBAR_FADE_MS);
  $('armhint').textContent = state.source === 'TOUCH' ? 'HALTEN ZUM FREIGEBEN' : '△ HALTEN ZUM FREIGEBEN';
  $('armbarhint').textContent = state.source === 'TOUCH' ? 'TIPPEN = SOFORT SPERREN' : '△ = SOFORT SPERREN';

  // Knöpfe leuchten, wenn ihre Funktion an ist
  $('b-touch').classList.toggle('on', state.touch);
  $('b-scifi').classList.toggle('on', state.scifi);
  $('b-stab').classList.toggle('on', state.stab);
  $('fx').classList.toggle('off', !state.scifi);
  // Einstellungs-Fenster: offen/zu und welcher Knopf je Zeile gewählt ist
  $('settings').classList.toggle('show', state.settingsOpen);
  $('b-settings').classList.toggle('on', state.settingsOpen);
  const padNav = state.source === 'CONTROLLER';
  settingRows.forEach((r, i) => {
    r.classList.toggle('sel', i === selRow && padNav);
    r.querySelectorAll('[data-set]').forEach((b, j) => b.classList.toggle('cursor', padNav && i === selRow && j === selVal));
  });
  for (const b of document.querySelectorAll('#settings [data-set]')) {
    b.classList.toggle('on', settingValue(b.dataset.set) === b.dataset.val);
    b.classList.toggle('busy', (b.dataset.set === 'videoMode' && state.videoBusy === b.dataset.val) || (b.dataset.set === 'leak' && !!state.leakBusy));
  }
  for (const b of document.querySelectorAll('#focus button')) {
    b.classList.toggle('on', b.dataset.focus === state.focus && !state.focusBusy);
    b.classList.toggle('busy', b.dataset.focus === state.focusBusy);
  }

  $('touch').classList.toggle('show', state.touch);
  // Kleine Box «MODUS TEST», solange kein PWM-Board angeschlossen ist (Trockenmodus)
  $('c-test').classList.toggle('show', !!t.dry_run);
  // «TON ANTIPPEN», solange der Ton noch gesperrt ist (Safari: erst nach einer Berührung)
  $('c-sound').classList.toggle('show', state.booted && state.sound && (!audio || audio.state !== 'running'));
  // Aufbau: TISCH oder ROV, mit «HALTEN», wenn Tiefe halten eingeschaltet ist
  $('v-drive').textContent = state.drive ? driveText() : '--';

  // Alarm bei Verbindungsverlust (erst nach der Startsequenz), alle 2 s piepsen
  // Ohne Verbindung: zuerst kurz der rote Alarm (wichtig, falls es beim Tauchen
  // passiert), nach 10 s – oder gleich beim Öffnen der Seite – der ruhigere
  // Bildschirm «ROV WIRD GESUCHT».
  if (!alive && !state.searchingSince) state.searchingSince = performance.now();
  if (alive) state.searchingSince = 0;
  const lostFor = state.searchingSince ? performance.now() - state.searchingSince : 0;
  const searching = !alive && !state.shutdown && !state.rebooting && (lostFor > SEARCH_AFTER_MS || (!state.booted && lostFor > 2500));
  $('search').classList.toggle('show', searching);
  if (searching) $('search-time').textContent = 'SUCHE SEIT ' + hms(lostFor / 1000);
  const alarm = state.booted && !alive && !searching;
  // Ersatzbild an: zählt als Bild (kein «KEIN VIDEOSIGNAL»), ist aber deutlich beschriftet
  const noVideo = !state.ersatz && !(link.state === 'ok' && video.readyState >= 2);
  syncErsatz();
  $('ersatz-tag').classList.toggle('show', state.ersatz);
  $('c-ersatz').classList.toggle('show', state.ersatz);
  $('c-vid').style.display = state.ersatz ? 'none' : '';   // Livebild-Werte sagen dann nichts aus, gibt oben Platz

  // ----- Bildmitte: immer nur EIN Inhalt, das Wichtigste gewinnt -----
  //   1. Verbindung zum ROV verloren
  //   2. Kein Videosignal
  //   3. Antrieb gesperrt
  //   4. Fadenkreuz (nur mit SCIFI)
  const center = alarm ? 'alarm' : noVideo ? 'novideo' : !state.armed ? 'arm' : state.scifi ? 'reticle' : '';
  $('alarm').classList.toggle('show', center === 'alarm');
  $('novideo').classList.toggle('hidden', !noVideo);              // gestreifter Hintergrund ohne Bild
  $('novideo').classList.toggle('notext', center !== 'novideo');  // Text nur, wenn er dran ist
  $('arm').classList.toggle('hide', center !== 'arm');
  $('powerbtns').classList.toggle('show', center === 'arm' && !state.shutdown && !state.rebooting);
  if (state.rebooting) {
    $('reboot-time').textContent = hms((performance.now() - state.rebooting) / 1000);
    // Erst wenn die Verbindung einmal weg war und jetzt wieder steht, ist der Pi neu gestartet
    if (!alive) state.rebootWentDown = true;
    if (alive && state.rebootWentDown && !state.rebootBack) {
      // Pi ist zurück: die kurze Start-Musik (6 s) spielen, danach Seite neu laden.
      // (Nach dem Neuladen dürfte Safari ohne Tipp keinen Ton mehr abspielen.)
      state.rebootBack = true;
      $('rebootscreen').querySelector('.title').textContent = 'PI IST ZURÜCK';
      $('rebootscreen').querySelector('.hint').textContent = 'Die Bedienseite startet gleich neu.';
      playMusic(false);
      setTimeout(() => location.reload(), (state.sound ? MUSIC_INTRO_S : 1) * 1000 + 300);
    }
  }
  // Nach dem Ausschalten statt «Verbindung verloren» einen ruhigen Hinweis zeigen
  if (state.shutdown || state.rebooting) $('alarm').classList.remove('show');   // gewollt -> kein Alarm
  $('reticle').classList.toggle('off', center !== 'reticle');
  if (alarm && !state.shutdown && !state.rebooting && (!alarmWas || performance.now() - lastAlarmBeep > 2000)) { SFX.alarm(); lastAlarmBeep = performance.now(); }
  alarmWas = alarm;

  feedMotorSound();   // Motorgeräusch nachführen (auch bei ruhigem Stick, sonst blendet er falsch aus)
  requestAnimationFrame(render);
}
requestAnimationFrame(render);

// ===== Startsequenz ======================================================
// Rein für die Stimmung – prüft aber wirklich, ob alles verbunden ist.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, maxMs) {
  const t0 = performance.now();
  while (performance.now() - t0 < maxMs) { if (check()) return true; await sleep(100); }
  return false;
}
// Jede Prüfung ist eine Zeile in der Tafel: Name, Detail (z.B. Adresse) und
// ein Status-Abzeichen. Während geprüft wird, blinkt «PRÜFE …»; danach
// erscheint OK (grün), ein Hinweis (gelb) oder GESPERRT (rot).
const BOOT_STEPS = 6;                 // Anzahl Zeilen (für den Fortschrittsbalken)
let bootDone = 0;
function bootRow(label) {
  const row = document.createElement('div');
  row.className = 'brow';
  row.innerHTML = '<span class="bname"></span><span class="bdetail"></span><span class="bstat run">PRÜFE …</span>';
  row.querySelector('.bname').textContent = label;
  $('bootrows').appendChild(row);
  requestAnimationFrame(() => row.classList.add('in'));   // sanft einblenden
  return row;
}
function bootResult(row, text, cls, detail) {
  const st = row.querySelector('.bstat');
  st.textContent = text; st.className = 'bstat ' + cls;
  if (detail) row.querySelector('.bdetail').textContent = detail;
  bootDone++;
  $('bootbar').style.width = (bootDone / BOOT_STEPS * 100) + '%';
}
async function check(label, test, maxMs, okText, failText, detailFn) {
  const row = bootRow(label);
  if (!skipBoot) await sleep(250);
  const ok = await waitFor(test, skipBoot ? 0 : maxMs);
  bootResult(row, ok ? okText : failText, ok ? 'ok' : 'warn', detailFn ? detailFn(ok) : '');
}

let skipBoot = false;
async function boot() {
  $('bootgo').classList.remove('show');
  await check('STEUER-LINK', linkAlive, 4000, 'OK', 'FEHLT', () => location.hostname);
  await check('VIDEO', () => link.state === 'ok' && video.readyState >= 2, 6000, 'OK', 'FEHLT',
    (ok) => ok ? `${video.videoWidth}×${video.videoHeight}` : 'WEBRTC');
  await check('PI-SENSOREN', () => !!state.telemetry, 2000, 'OK', 'KEINE DATEN',
    (ok) => ok && state.telemetry.cpu_temp != null ? `${Math.round(state.telemetry.cpu_temp)} °C` : '');
  // Lecksensor: gut ist nur «eingemessen und trocken». Alles andere erscheint gelb.
  await check('LECKSENSOR', () => state.telemetry?.leak?.state === 'trocken' && state.telemetry.leak.calibrated, 2500, 'TROCKEN',
    'PRÜFEN', () => { const l = state.telemetry?.leak; return !l?.state ? 'KEINE DATEN' : l.state !== 'trocken' ? l.state.toUpperCase() : l.calibrated ? '' : 'EINMESSEN'; });
  await check('EINGABE', () => !!currentPad() || state.touch, 1500, 'BEREIT', 'TASTE DRÜCKEN',
    () => currentPad() ? 'CONTROLLER' : state.touch ? 'TOUCH' : 'CONTROLLER / TOUCH');
  const arm = bootRow('ANTRIEB');
  if (!skipBoot) await sleep(300);
  bootResult(arm, 'GESPERRT', 'bad', 'SICHERHEIT');
  $('bootgo').textContent = 'ANTIPPEN ZUM STARTEN';
  $('bootgo').classList.add('show');
}
boot();   // Systemcheck läuft gleich beim Öffnen der Seite

// ----- Musik «The Pressure Below» -----
// Beim Start (Tipp auf «ANTIPPEN ZUM STARTEN»): die ersten 6 Sekunden, am Ende
// ausgeblendet. Mit SCIFI: der ganze Track in Endlosschleife, solange SCIFI an ist.
// Beides nur, wenn TON an ist. Abgespielt über Web Audio (nur so lässt sich die
// Lautstärke auf dem iPad sanft regeln).
const MUSIC_INTRO_S = 6;       // Länge der Start-Musik
const MUSIC_INTRO_FADE_S = 2;  // davon die letzten 2 s ausblenden
const MUSIC_VOL = 0.8, MUSIC_LOOP_VOL = 0.5;   // Lautstärken (Schleife leiser, läuft im Hintergrund)
let musicData = fetch('/static/sounds/music.mp3').then((r) => r.arrayBuffer()).catch(() => null);   // schon mal laden
let musicBuf = null;           // fertig dekodierter Track
let music = null;              // { src, gain, loop } – was gerade läuft
// Gemeinsamer «Leiser-Regler» für die Musik: senkt sie, solange ein Motorton klingt
let musicDuck = null;
const MUSIC_DUCK = 0.3;        // Musik auf 30 % während Motorton

async function getMusic() {
  if (musicBuf || !audio) return musicBuf;
  const data = await musicData;
  if (!data) return null;
  try { musicBuf = await audio.decodeAudioData(data.slice(0)); } catch (e) { musicBuf = null; }
  return musicBuf;
}
function stopMusic(fadeS = 0.8) {
  if (!music) return;
  const { src, gain } = music;
  const t = audio.currentTime;
  gain.gain.cancelScheduledValues(t);
  gain.gain.setValueAtTime(gain.gain.value, t);
  gain.gain.linearRampToValueAtTime(0, t + fadeS);
  try { src.stop(t + fadeS + 0.05); } catch {}
  music = null;
}
async function playMusic(loop) {
  const buf = await getMusic();
  if (!buf || !audio || !state.sound) return;
  stopMusic(0.3);
  const src = audio.createBufferSource();
  src.buffer = buf; src.loop = loop;
  const gain = audio.createGain();
  if (!musicDuck) { musicDuck = audio.createGain(); musicDuck.connect(audio.destination); }
  src.connect(gain).connect(musicDuck);
  const t = audio.currentTime;
  if (loop) {
    // sanft einblenden, dann endlos
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(MUSIC_LOOP_VOL, t + 1.5);
    src.start(t);
  } else {
    // 6 Sekunden, die letzten 2 davon leiser werdend, danach Ruhe
    gain.gain.setValueAtTime(MUSIC_VOL, t);
    gain.gain.setValueAtTime(MUSIC_VOL, t + MUSIC_INTRO_S - MUSIC_INTRO_FADE_S);
    gain.gain.linearRampToValueAtTime(0, t + MUSIC_INTRO_S);
    src.start(t, 0, MUSIC_INTRO_S);
    src.onended = () => { if (music && music.src === src) music = null; };
  }
  music = { src, gain, loop };
}
// Passt die Musik an SCIFI und TON an (aufgerufen beim Umschalten)
function updateMusic() {
  if (!state.booted || !audio) return;
  const wantLoop = state.sound && state.scifi;
  if (wantLoop && !(music && music.loop)) playMusic(true);
  if (!wantLoop && music && music.loop) stopMusic(1.2);
  if (!state.sound) stopMusic(0.3);
}

// ----- Ton freischalten (Safari erlaubt Ton erst nach einer Berührung) -----
function initAudio() {
  // iPad: Ton auch abspielen, wenn das Gerät auf «Stumm» steht (sonst schweigt
  // die Web-Audio-Ausgabe still). Gibt es erst ab iPadOS 16.4.
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  if (!audio) {
    try { audio = new (window.AudioContext || window.webkitAudioContext)(); loadSamples(); } catch {}
  }
  // Safari startet die Ausgabe teils «angehalten» – ausdrücklich fortsetzen
  if (audio && audio.state === 'suspended') audio.resume().catch(() => {});
}
// Antippen (auch während des Systemchecks) beendet die Startsequenz.
const onBootTap = () => finishBoot();

// Beendet die Startsequenz und zeigt das Video.
function finishBoot() {
  if (state.booted) return;
  skipBoot = true;
  initAudio();
  SFX.boot();
  // Musik: mit SCIFI gleich die Endlosschleife, sonst die 6-Sekunden-Version
  playMusic(state.scifi);
  video.play().catch(() => {});
  // Echtes Vollbild anfragen: blendet auf dem iPad auch die Statuszeile
  // (Uhrzeit, WLAN, Akku) aus. Geht nur direkt nach einer Berührung, darum hier.
  // Klappt es nicht (z.B. iPhone), passiert einfach nichts.
  try {
    const el = document.documentElement;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    const p = req && req.call(el);
    if (p && p.catch) p.catch(() => {});
  } catch {}
  $('boot').classList.add('gone');
  state.booted = true;
  // Gegen Missverständnisse: nach dem Start ist der Antrieb immer gesperrt
  state.armed = false;
}
// «click» statt «pointerdown»: Safari auf dem iPad gibt Ton erst frei, wenn der
// Finger wieder losgelassen wurde – click kommt genau dann.
$('boot').addEventListener('click', onBootTap);
// Auch eine Controller-Taste startet (praktisch, wenn das iPad im Halter steckt).
// Töne gibt es dann erst nach der ersten Berührung des Bildschirms.
let padWasPressed = false;   // war beim letzten Durchgang eine Taste gedrückt?
const bootPadWatch = setInterval(() => {
  const pad = currentPad();
  const pressed = pad && pad.buttons.some((b) => b.pressed);
  if (pressed && !padWasPressed) {
    // gedrückte Tasten merken, damit sie nicht gleich noch eine Aktion auslösen
    prevButtons = pad.buttons.map((b) => b.pressed);
    finishBoot();
  }
  padWasPressed = !!pressed;
  if (state.booted) clearInterval(bootPadWatch);
}, 100);
