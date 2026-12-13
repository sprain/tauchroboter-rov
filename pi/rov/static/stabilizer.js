// stabilizer.js – digitale Bildstabilisierung direkt im iPad.
//
// Die Idee in einfachen Worten
// ----------------------------
// Wackelt das ROV, verschiebt sich das ganze Bild ein paar Pixel hin und her.
// Wir messen bei jedem neuen Bild, um wie viel es sich gegenüber dem vorigen
// verschoben hat, und schieben es um genau diesen Betrag zurück. Damit dabei
// keine schwarzen Ränder sichtbar werden, vergrössern wir das Bild leicht
// (Zoom 1.15 = 15 %). Der überstehende Rand ist unser Spielraum.
//
// Gewolltes Bewegen (Drehen, Vorwärtsfahren) soll aber NICHT weggerechnet
// werden. Darum folgt das Bild der Bewegung langsam und weich nach: schnelles
// Zittern wird geschluckt, langsame Schwenks kommen durch.
//
// Wie messen wir die Verschiebung? («Projektionsverfahren»)
//   1. Das Bild wird auf 160 × 90 Pixel verkleinert und in Graustufen umgerechnet.
//   2. Für jede Spalte zählen wir alle Helligkeiten zusammen -> eine Zahlenreihe
//      mit 160 Werten («Spaltenprofil»). Ebenso für jede Zeile (90 Werte).
//   3. Verschiebt sich das Bild nach rechts, verschiebt sich auch das Profil
//      nach rechts. Wir probieren Verschiebungen von -12 bis +12 aus und nehmen
//      die, bei der altes und neues Profil am besten übereinanderpassen.
//   Das ist sehr schnell (wenige tausend Rechenschritte pro Bild) und klappt
//   gut bei seitlichem und senkrechtem Wackeln. Drehungen um die Längsachse
//   (Rollen) erkennt es nicht; dafür bauen wir später einen Lagesensor ein.
//
// Was die Stabilisierung NICHT kann: Im trüben Wasser ohne Struktur (nur
// grünes Nichts) gibt es nichts zu vergleichen. Dann merkt sie das an der
// «Sicherheit» der Messung und hält einfach still.

const W = 160, H = 90;      // Grösse des Messbilds (16:9 wie die Kamera)
const SEARCH = 12;          // grösste gesuchte Verschiebung pro Bild, in Messpixeln
// Stärke-Stufen. Zwei Stellschrauben:
//   zoom   = wie stark das Bild vergrössert wird. Mehr Zoom = mehr Rand, um den
//            das Bild verschoben werden darf -> grösseres Wackeln wird geschluckt,
//            aber man sieht etwas weniger vom Bild (und es wird etwas unschärfer).
//   smooth = wie schnell das Bild gewollter Bewegung folgt (0..1). Kleiner =
//            ruhiger, aber Schwenks kommen träger durch.
export const STAB_LEVELS = {
  leicht:  { zoom: 1.10, smooth: 0.12 },
  mittel:  { zoom: 1.15, smooth: 0.06 },   // bisherige Einstellung
  stark:   { zoom: 1.22, smooth: 0.03 },
  maximal: { zoom: 1.30, smooth: 0.015 },
};
const MIN_CONFIDENCE = 0.15; // darunter trauen wir der Messung nicht

export class Stabilizer {
  /**
   * @param {HTMLVideoElement} video   das Video, das stabilisiert wird
   * @param {(css: string) => void} apply  Funktion, die die berechnete
   *        Verschiebung anwendet (bekommt einen CSS-Text wie "scale(1.15) translate(3px,-2px)")
   */
  constructor(video, apply) {
    this.video = video;
    this.apply = apply;
    this.enabled = false;
    // Unsichtbare Zeichenfläche, auf der wir das verkleinerte Bild ansehen.
    // willReadFrequently: sagt Safari, dass wir oft Pixel auslesen (schneller).
    this.canvas = document.createElement('canvas');
    this.canvas.width = W; this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

    this.prevCols = null;   // Spaltenprofil des vorigen Bildes
    this.prevRows = null;   // Zeilenprofil des vorigen Bildes
    this.path = { x: 0, y: 0 };     // wo der Bildinhalt «wirklich» ist (aufsummierte Bewegung)
    this.smooth = { x: 0, y: 0 };   // wo wir ihn zeigen möchten (geglättet)
    this.offset = { x: 0, y: 0 };   // aktuelle Korrektur in Bildschirmpixeln
    this.confidence = 0;            // Sicherheit der letzten Messung, 0..1
    this.contrast = 0;              // wie viel Struktur das Bild hat (0 = einfarbig/schwarz)
    this.measured = 0;              // Anzahl gemessener Bilder (zur Kontrolle in der Anzeige)
    this.zoom = 1;                  // aktueller Zoom (gleitet weich zwischen 1 und ZOOM)
    this.setLevel('mittel');

    this._loop = this._loop.bind(this);
    this._schedule();
  }

  /** Stärke wählen: 'leicht', 'mittel', 'stark' oder 'maximal'. */
  setLevel(name) {
    const lv = STAB_LEVELS[name] || STAB_LEVELS.mittel;
    this.ZOOM = lv.zoom; this.SMOOTH = lv.smooth;
  }

  /** Stabilisierung ein- oder ausschalten. */
  setEnabled(on) {
    this.enabled = on;
    // Messung zurücksetzen, damit kein alter Versatz «hängen» bleibt
    this.prevCols = this.prevRows = null;
    this.path = { x: 0, y: 0 };
    this.smooth = { x: 0, y: 0 };
  }

  // Für jedes neue Videobild einmal aufrufen. requestVideoFrameCallback meldet
  // sich genau dann, wenn ein neues Bild da ist (Safari ab Version 15.4);
  // sonst nehmen wir den normalen Bildschirmtakt.
  _schedule() {
    if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(this._loop);
    else requestAnimationFrame(this._loop);
  }

  _loop() {
    try { this._step(); } catch (e) { /* einzelnes Bild verpasst: egal */ }
    this._schedule();
  }

  _step() {
    // Zoom weich ein-/ausblenden statt hart umschalten (sieht filmischer aus)
    const targetZoom = this.enabled ? this.ZOOM : 1;
    this.zoom += (targetZoom - this.zoom) * 0.15;

    if (this.enabled && this.video.readyState >= 2) {
      this._measure();
    } else {
      // ausgeschaltet: Korrektur sanft auf 0 zurückführen
      this.offset.x *= 0.85; this.offset.y *= 0.85;
      this.confidence = 0;
    }
    this.apply(`scale(${this.zoom.toFixed(4)}) translate(${this.offset.x.toFixed(1)}px, ${this.offset.y.toFixed(1)}px)`);
  }

  _measure() {
    // 1. Aktuelles Bild verkleinert auf die Messfläche malen und Pixel holen
    this.ctx.drawImage(this.video, 0, 0, W, H);
    const px = this.ctx.getImageData(0, 0, W, H).data;   // RGBA, 4 Zahlen pro Pixel

    // 2. Profile berechnen: Helligkeit pro Spalte und pro Zeile aufsummieren
    const cols = new Float32Array(W);
    const rows = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        // Helligkeit ≈ 0.3·Rot + 0.6·Grün + 0.1·Blau (so sieht das Auge)
        const g = 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2];
        cols[x] += g;
        rows[y] += g;
      }
    }
    // Kontrolle: Wie stark schwanken die Helligkeiten? Bleibt das bei 0, liefert
    // der Browser uns kein echtes Bild (oder die Kamera sieht nur eine Fläche).
    let mn = Infinity, mx = -Infinity;
    for (const v of cols) { if (v < mn) mn = v; if (v > mx) mx = v; }
    this.contrast = (mx - mn) / (H * 255);   // 0..1
    this.measured++;
    normalize(cols); normalize(rows);   // Helligkeitsschwankungen herausrechnen

    if (this.prevCols) {
      // 3. Verschiebung gegenüber dem vorigen Bild suchen
      const dx = findShift(this.prevCols, cols, SEARCH);
      const dy = findShift(this.prevRows, rows, Math.round(SEARCH * H / W) + 2);
      this.confidence = Math.min(dx.confidence, dy.confidence);

      if (this.confidence > MIN_CONFIDENCE) {
        // Messung glaubwürdig: Bewegung aufsummieren
        this.path.x += dx.shift;
        this.path.y += dy.shift;
      }
      // Geglättete Wunschposition folgt der echten Bewegung langsam nach
      this.smooth.x += (this.path.x - this.smooth.x) * this.SMOOTH;
      this.smooth.y += (this.path.y - this.smooth.y) * this.SMOOTH;

      // 4. Korrektur = Wunschposition minus echte Position, in Bildschirmpixel umrechnen
      const el = this.video.getBoundingClientRect();
      // getBoundingClientRect enthält schon den Zoom, darum durch zoom teilen
      const scale = (el.width / this.zoom) / W;     // Bildschirmpixel pro Messpixel
      let ox = (this.smooth.x - this.path.x) * scale;
      let oy = (this.smooth.y - this.path.y) * scale;

      // Nicht weiter schieben, als der Zoom-Rand erlaubt (sonst schwarze Ränder)
      const maxX = ((this.ZOOM - 1) * (el.width / this.zoom)) / (2 * this.ZOOM);
      const maxY = ((this.ZOOM - 1) * (el.height / this.zoom)) / (2 * this.ZOOM);
      if (Math.abs(ox) > maxX) { ox = Math.sign(ox) * maxX; this.smooth.x = this.path.x + ox / scale; }
      if (Math.abs(oy) > maxY) { oy = Math.sign(oy) * maxY; this.smooth.y = this.path.y + oy / scale; }
      this.offset.x = ox; this.offset.y = oy;
    }
    this.prevCols = cols; this.prevRows = rows;
  }
}

/** Zahlenreihe auf Mittelwert 0 und Streuung 1 bringen. Dadurch stört es
 *  nicht, wenn das ganze Bild heller oder dunkler wird. */
function normalize(a) {
  let mean = 0;
  for (const v of a) mean += v;
  mean /= a.length;
  let sd = 0;
  for (let i = 0; i < a.length; i++) { a[i] -= mean; sd += a[i] * a[i]; }
  sd = Math.sqrt(sd / a.length) || 1;
  for (let i = 0; i < a.length; i++) a[i] /= sd;
}

/**
 * Sucht die Verschiebung s, bei der cur[i + s] am besten zu prev[i] passt.
 * Liefert { shift, confidence }. shift kann auch Bruchteile haben (z.B. 2.3),
 * confidence ist 0 (unsicher) bis 1 (sehr sicher).
 */
function findShift(prev, cur, range) {
  const n = prev.length;
  const costs = [];
  for (let s = -range; s <= range; s++) {
    // Mittlerer Unterschied zwischen den beiden Profilen bei Verschiebung s
    let sum = 0, count = 0;
    for (let i = Math.max(0, -s); i < Math.min(n, n - s); i++) {
      sum += Math.abs(prev[i] - cur[i + s]);
      count++;
    }
    costs.push(sum / count);
  }
  // Kleinsten Unterschied finden
  let best = 0;
  for (let k = 1; k < costs.length; k++) if (costs[k] < costs[best]) best = k;

  // Feinjustierung: durch den besten Punkt und seine Nachbarn eine Parabel
  // legen; ihr Tiefpunkt liegt meist zwischen zwei ganzen Pixeln.
  let frac = 0;
  if (best > 0 && best < costs.length - 1) {
    const a = costs[best - 1], b = costs[best], c = costs[best + 1];
    const d = a - 2 * b + c;
    if (d > 0) frac = 0.5 * (a - c) / d;
  }
  // Sicherheit: Wie deutlich ist das Minimum? Sind alle Werte etwa gleich
  // (z.B. einfarbiges Wasser), ist die Messung wertlos.
  const avg = costs.reduce((p, q) => p + q, 0) / costs.length;
  const confidence = avg > 0 ? Math.max(0, Math.min(1, (avg - costs[best]) / avg)) : 0;
  return { shift: best - range + frac, confidence };
}
