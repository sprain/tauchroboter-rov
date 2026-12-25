/* Motorengeräusch für das ROV: Man hört, in welche Richtung und mit wie viel Leistung gefahren wird.
 *
 * Alles wird im Browser berechnet (Web Audio), ohne Tondateien und ohne Bibliotheken.
 *
 * Was man hört
 *   vorwärts   gleichmässiges Brummen
 *   rückwärts  tieferes Brummen, das an- und abschwillt
 *   auf        Ton, der immer wieder steigt
 *   ab         Ton, der immer wieder fällt
 *   links      tiefes Klopfen, im Kopfhörer links
 *   rechts     höheres Klopfen, im Kopfhörer rechts
 * Mehr Leistung = etwas höher und lauter. Stillstand = still. Jede Richtung klingt auch ohne Stereo anders.
 * Damit es nicht nervt: Der Ton meldet sich, wenn sich etwas ändert. Bleibt der Stick ruhig, geht er nach
 * gut einer halben Sekunde auf rund ein Viertel zurück und bleibt nur noch leise im Hintergrund.
 *
 * Benutzung
 *   const ton = new ROVMotorSound();              // oder { volume: 0.6, enabled: true }
 *   element.addEventListener('pointerup', () => ton.unlock());
 *       // unlock() bei JEDER Berührung oder Taste aufrufen, das kostet nichts. Browser (vor allem Safari auf dem
 *       // iPad) erlauben Ton erst nach einer Berührung, ein Gamecontroller zählt nicht. Nach einem Anruf oder
 *       // App-Wechsel weckt derselbe Aufruf den Ton wieder.
 *   ton.set({ surge, yaw, heave });               // mindestens 4-mal pro Sekunde, gern bei jedem Bild
 *       // je -1..1: surge + = vorwärts, yaw + = rechts, heave + = auf. Vorher mit der Drosselung malnehmen
 *       // (z.B. 350/500), damit "Tisch" leiser klingt als "Voll". Motoren gesperrt = lauter Nullen.
 *   ton.volume(0.5);   ton.enable(false);         // Lautstärke 0..1, ein/aus
 *   ton.close();                                  // aufräumen
 *
 * Sicherung: Kommt 0.6 s lang kein set(), wird es still. Ein hängendes Programm brummt also nicht weiter.
 *
 * Kleine Lautsprecher (iPad, Handy) geben Töne unter etwa 300 Hz kaum wieder. Darum tragen die
 * Obertöne (2., 3. Teilton) einen grösseren Anteil: Man hört Brummen und Klopfen auch dort, im
 * Kopfhörer klingt es fast gleich. Links bleibt deutlich tiefer als rechts.
 */
(function (root) {
  'use strict';
  const TAU = 2 * Math.PI, STILL_S = .6, QUIET = .02, REST = .25, HOLD_S = .6, FADE_S = .9, NEW = .1; // REST: Rest-Lautstärke bei ruhigem Stick; NEW: ab dieser Änderung meldet sich der Ton neu
  const clamp = (v, a, b) => Math.max(a, Math.min(b, Number.isFinite(v) ? v : 0));
  /* Weiche Hüllkurve: 0 am Anfang und Ende, damit nichts knackst */
  const hull = (x, up, down) => Math.min(1, x / up, (1 - x) / down) ** 2 * (3 - 2 * Math.min(1, x / up, (1 - x) / down));

  /* Kurze Klangschleifen, einmal berechnet. Ganze Schwingungszahlen pro Schleife: Anfang und Ende passen nahtlos. */
  const hum = (f, parts) => (t) => parts.reduce((s, [n, a, d]) => s + a * Math.sin(TAU * (f * n + d) * t + n), 0);
  const HUM = [[1, .45, 0], [1, .08, 2], [2, .40, 0], [3, .20, 0], [4, .07, 0]]; // 2. und 3. Teilton kräftiger: hörbar auf kleinen Lautsprechern
  const glide = (f0, f1, len) => (t) => { // Tonhöhe gleitet innerhalb einer Schleife von f0 nach f1
    const k = Math.log(f1 / f0) / len, ph = TAU * f0 * (Math.exp(k * t) - 1) / k;
    return (Math.sin(ph) + .08 * Math.sin(2 * ph)) * hull(t / len, .35, .45);
  };
  // Klopfen mit Obertönen (2f, 3f): Ein tiefes Klopfen bleibt so auch auf dem iPad-Lautsprecher hörbar
  const knock = (f, len, decay, o2 = 0, o3 = 0) => (t) => hull(Math.min(1, t / .024) / 2, .5, .5) * Math.exp(-t / decay) * (Math.sin(TAU * f * t) + o2 * Math.sin(TAU * 2 * f * t) + o3 * Math.sin(TAU * 3 * f * t)) / (1 + o2 + o3) * Math.min(1, (len - t) / .02);
  const LOOPS = {
    fwd:   { len: 1,   gain: .24, rate: [.90, 1.40], wave: hum(130, HUM) },
    back:  { len: 1,   gain: .28, rate: [.90, 1.25], wave: ((h) => (t) => h(t) * (.25 + .75 * (.5 - .5 * Math.cos(TAU * 3 * t))))(hum(100, HUM)) },
    up:    { len: 1.2, gain: .15, rate: [.90, 1.25], wave: glide(260, 440, 1.2) },
    down:  { len: 1.2, gain: .15, rate: [.90, 1.25], wave: glide(440, 260, 1.2) },
    left:  { len: .5,  gain: .42, rate: [.85, 1.25], wave: knock(290, .5, .05, .7, .35), pan: -.7 }, // 290 Hz + Obertöne 580/870: klar tiefer als rechts (560)
    right: { len: .5,  gain: .22, rate: [.85, 1.25], wave: knock(560, .5, .035), pan: .7 },
  };

  class ROVMotorSound {
    constructor(o = {}) {
      this.vol = clamp(o.volume ?? .6, 0, 1); this.on = o.enabled ?? true; this.given = o.context || null;
      this.ctx = null; this.v = {}; this.last = -9; this.timer = null;
    }

    /* Bei einer Berührung oder Taste aufrufen: baut den Ton beim ersten Mal auf und weckt ihn sonst */
    unlock() {
      if (!this.on) return;
      if (!this.ctx) this._build();
      if (this.ctx && !this.given && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    }

    _build() {
      const AC = root.AudioContext || root.webkitAudioContext; if (!this.given && !AC) return;
      const c = this.ctx = this.given || new AC({ latencyHint: 'interactive' });
      this.master = c.createGain(); this.master.gain.value = 0;
      const lim = c.createDynamicsCompressor(); lim.threshold.value = -10; lim.ratio.value = 6; // mehrere Stimmen zugleich: nicht übersteuern
      const soft = c.createBiquadFilter(); soft.type = 'lowpass'; soft.frequency.value = 1100; soft.Q.value = .5; // nimmt die Schärfe weg
      this.master.connect(soft); soft.connect(lim); lim.connect(c.destination);
      for (const k in LOOPS) {
        const L = LOOPS[k], n = Math.round(L.len * c.sampleRate), buf = c.createBuffer(1, n, c.sampleRate), d = buf.getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = L.wave(i / c.sampleRate);
        const g = c.createGain(); g.gain.value = 0;
        if (L.pan && c.createStereoPanner) { const p = c.createStereoPanner(); p.pan.value = L.pan; g.connect(p); p.connect(this.master); } else g.connect(this.master);
        this.v[k] = { src: null, buf, g, L, ref: 0, since: 0 }; this._start(this.v[k]);
      }
      this._master();
      if (!this.given) this.timer = setInterval(() => { if (c.currentTime - this.last > STILL_S) this._all(0, 0, 0); }, 150);
    }

    /* Schleife von vorne beginnen, damit man z.B. den steigenden Ton sofort hört und nicht erst mitten drin */
    _start(v) {
      if (v.src) { v.src.stop(); v.src.disconnect(); }
      const s = v.src = this.ctx.createBufferSource(); s.buffer = v.buf; s.loop = true; s.playbackRate.value = v.L.rate[0]; s.connect(v.g); s.start();
    }

    _master() { if (this.ctx) this.master.gain.setTargetAtTime(this.on ? 1.25 * this.vol ** 1.6 : 0, this.ctx.currentTime, .03); }
    volume(x) { this.vol = clamp(x, 0, 1); this._master(); }
    enable(b) { this.on = !!b; this._master(); }

    set({ surge = 0, yaw = 0, heave = 0 } = {}) { if (!this.ctx) return; this.last = this.ctx.currentTime; this._all(surge, yaw, heave); }

    _all(surge, yaw, heave) {
      this._one('fwd', surge); this._one('back', -surge); this._one('up', heave); this._one('down', -heave); this._one('right', yaw); this._one('left', -yaw);
    }
    _one(k, x) {
      const v = this.v[k], { g, L } = v, t = this.ctx.currentTime, p = clamp(x, 0, 1), on = p > QUIET;
      if (on && !v.ref && g.gain.value < .01) this._start(v);
      if (!on) v.ref = 0; else if (Math.abs(p - v.ref) > NEW || !v.ref) { v.ref = p; v.since = t; }
      const fresh = REST + (1 - REST) * Math.exp(-Math.max(0, t - v.since - HOLD_S) / FADE_S);
      g.gain.setTargetAtTime(on ? L.gain * (.3 + .7 * p) * fresh : 0, t, on ? .05 : .09);
      if (on) v.src.playbackRate.setTargetAtTime(L.rate[0] + (L.rate[1] - L.rate[0]) * p, t, .06); // beim Loslassen Tonhöhe stehen lassen
    }

    close() { clearInterval(this.timer); for (const k in this.v) try { this.v[k].src.stop(); } catch {} if (this.ctx && !this.given) this.ctx.close().catch(() => {}); this.ctx = null; this.v = {}; }
  }
  root.ROVMotorSound = ROVMotorSound;
})(typeof window !== 'undefined' ? window : globalThis);
