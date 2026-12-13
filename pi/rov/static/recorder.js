// recorder.js – Aufnahme direkt auf dem iPad.
//
// Unterschied zur Aufnahme auf dem Pi:
//   Pi:   speichert den Videostrom 1:1, wie er aus der Kamera kommt (beste Qualität,
//         aber ungedreht und ohne Stabilisierung).
//   iPad: nimmt das Bild so auf, wie es auf dem Bildschirm erscheint – also
//         180° gedreht und stabilisiert, falls eingeschaltet. Dafür wird das
//         Bild ein zweites Mal komprimiert (etwas weniger Qualität), und
//         Störungen der Funkverbindung landen mit in der Datei.
//
// So funktioniert es:
//   1. Für jedes neue Videobild malen wir es auf eine unsichtbare Zeichenfläche
//      (Canvas, 1280 × 720) – mit derselben Drehung und Verschiebung wie auf dem
//      Bildschirm.
//   2. captureStream() macht aus der Zeichenfläche wieder einen Videostrom.
//   3. MediaRecorder (im Browser eingebaut) komprimiert diesen Strom laufend
//      in eine Videodatei (auf dem iPad: MP4 mit H.264).
//   4. Beim Stoppen bekommen wir die fertige Datei als «Blob» (ein Stück Daten
//      im Speicher), die man dann in Fotos sichern oder herunterladen kann.

// Grösse der Aufnahme: so gross wie das ankommende Kamerabild (z.B. 1920 × 1080).
// W/H unten sind nur der Startwert, start() übernimmt die echte Grösse.
const FPS = 30;
const BITRATE = 10_000_000;     // 10 Mbit/s: gute Qualität, ca. 1,1 GB pro Viertelstunde

export class LocalRecorder {
  /**
   * @param {HTMLVideoElement} video   das Livebild
   * @param {() => {rot180: boolean, zoom: number, ox: number, oy: number}} getView
   *        liefert die aktuelle Darstellung: gedreht?, Zoom und Verschiebung
   *        (in Bildschirmpixeln, wie in der Stabilisierung)
   */
  constructor(video, getView) {
    this.video = video;
    this.getView = getView;
    this.rec = null;          // der MediaRecorder, solange aufgenommen wird
    this.chunks = [];         // Datenstücke, die der Recorder liefert
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1920; this.canvas.height = 1080;
    this.ctx = this.canvas.getContext('2d');
    this._draw = this._draw.bind(this);
  }

  /** Kann dieser Browser überhaupt aufnehmen? */
  static supported() {
    return typeof MediaRecorder !== 'undefined' && !!HTMLCanvasElement.prototype.captureStream;
  }

  /** Welches Dateiformat? Safari kann MP4, Chrome meist nur WebM. */
  static mimeType() {
    for (const t of ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm']) {
      if (MediaRecorder.isTypeSupported(t)) return t;
    }
    return '';
  }

  get recording() { return !!this.rec; }

  start() {
    if (this.rec) return;
    this.mime = LocalRecorder.mimeType();
    // Zeichenfläche so gross wie das Kamerabild machen
    this.canvas.width = this.video.videoWidth || 1920;
    this.canvas.height = this.video.videoHeight || 1080;
    const stream = this.canvas.captureStream(FPS);   // Zeichenfläche -> Videostrom
    this.chunks = [];
    this.rec = new MediaRecorder(stream, { mimeType: this.mime, videoBitsPerSecond: BITRATE });
    // Jede Sekunde ein Datenstück abholen (dann geht bei einem Absturz weniger verloren)
    this.rec.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.rec.start(1000);
    this.started = new Date();
    this._schedule();
  }

  /** Stoppt und liefert die fertige Datei (als File mit sinnvollem Namen). */
  stop() {
    return new Promise((resolve) => {
      if (!this.rec) return resolve(null);
      const rec = this.rec;
      rec.onstop = () => {
        const ext = this.mime.includes('mp4') ? 'mp4' : 'webm';
        // Dateiname wie auf dem Pi, mit «ipad» davor: ipad_2026-12-13_14-05-00.mp4
        const d = this.started, p = (n) => String(n).padStart(2, '0');
        const name = `ipad_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.${ext}`;
        resolve(new File(this.chunks, name, { type: this.mime.split(';')[0] }));
        this.chunks = [];
      };
      this.rec = null;
      rec.stop();
    });
  }

  _schedule() {
    if (!this.rec) return;
    // Bei jedem neuen Videobild zeichnen (Safari ab 15.4), sonst im Bildschirmtakt
    if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(this._draw);
    else requestAnimationFrame(this._draw);
  }

  _draw() {
    if (!this.rec) return;
    const v = this.getView();
    const ctx = this.ctx;
    const W = this.canvas.width, H = this.canvas.height;
    // Bildschirmpixel -> Aufnahmepixel (das Video ist auf dem Bildschirm meist kleiner/grösser)
    const k = W / (this.video.clientWidth || W);
    ctx.save();
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    // Dieselben Schritte wie die CSS-Transformation auf dem Bildschirm:
    // um die Mitte drehen, zoomen, verschieben.
    ctx.translate(W / 2, H / 2);
    if (v.rot180) ctx.rotate(Math.PI);
    ctx.scale(v.zoom, v.zoom);
    ctx.translate(v.ox * k, v.oy * k);
    try { ctx.drawImage(this.video, -W / 2, -H / 2, W, H); } catch { /* noch kein Bild */ }
    ctx.restore();
    this._schedule();
  }
}
