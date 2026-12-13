// video.js – holt das Livebild direkt von MediaMTX per WebRTC.
//
// Warum nicht mehr das <iframe> wie in Version 1?
//   Das iframe zeigt eine fertige Seite von MediaMTX. Unsere Seite darf aus
//   Sicherheitsgründen nicht «hineinschauen». Für das Drehen und die
//   Bildstabilisierung müssen wir aber jedes Bild selbst in der Hand haben.
//   Darum holen wir den Videostrom direkt in ein eigenes <video>-Element.
//
// Wie funktioniert das? (WHEP = «WebRTC-HTTP Egress Protocol», ein Standard)
//   1. Safari beschreibt in einem «Angebot» (SDP-Text), welche Videoformate
//      es versteht und unter welchen Adressen es erreichbar ist.
//   2. Dieses Angebot schicken wir per HTTP POST an MediaMTX:
//        http://rov.local:8889/cam/whep
//   3. MediaMTX antwortet mit seiner «Antwort» (auch SDP-Text).
//   4. Ab dann fliesst das Video direkt per UDP vom Pi zum iPad, mit sehr
//      wenig Verzögerung (typisch 100–250 ms).
//   Fällt die Verbindung aus, bauen wir sie nach 2 Sekunden neu auf.

export class VideoLink {
  /**
   * @param {HTMLVideoElement} videoEl  das <video>-Element, in dem das Bild erscheinen soll
   * @param {string} path               Name des Kamera-Pfads in MediaMTX (bei uns "cam")
   */
  constructor(videoEl, path = 'cam') {
    this.video = videoEl;
    // location.hostname = Adresse, unter der die Bedienseite geöffnet wurde (rov.local oder IP)
    this.url = `http://${location.hostname}:8889/${path}/whep`;
    this.pc = null;            // die WebRTC-Verbindung (RTCPeerConnection)
    this.session = null;       // Adresse der Sitzung bei MediaMTX (zum sauberen Abmelden)
    this.state = 'aus';        // Text für die Anzeige: aus / verbinde / ok / fehler
    this.stats = {};           // letzte Messwerte (Bilder/s, Datenrate, Puffer …)
    this._lastBytes = null;    // für die Datenrate: Bytes beim letzten Messen
    this._lastTs = null;       //   … und Zeitpunkt dazu
    this._lastFrames = null;   // für Bilder/s: Anzahl dekodierter Bilder beim letzten Messen
    this._retry = null;        // Zeitgeber für Neuversuch
  }

  /** Verbindung starten (oder neu starten). */
  async start() {
    this.stop();               // alte Verbindung zuerst abbauen
    this._lastBytes = this._lastFrames = this._lastTs = null;   // Messung neu beginnen
    this.stats = {};
    this.state = 'verbinde';
    try {
      // Neue WebRTC-Verbindung. Keine STUN/TURN-Server nötig: Pi und iPad
      // sind im selben Netz und finden sich direkt.
      const pc = new RTCPeerConnection();
      this.pc = pc;

      // Wir wollen nur EMPFANGEN (recvonly), und zwar Video.
      pc.addTransceiver('video', { direction: 'recvonly' });

      // Sobald der Videostrom ankommt: ins <video>-Element hängen und abspielen.
      pc.ontrack = (ev) => {
        this.video.srcObject = ev.streams[0] || new MediaStream([ev.track]);
        // play() kann scheitern, wenn Safari noch keine Berührung gesehen hat.
        // Das Video ist stumm, darum klappt es in der Regel trotzdem.
        this.video.play().catch(() => {});
      };

      // Verbindung bricht ab -> neu versuchen
      pc.onconnectionstatechange = () => {
        if (pc !== this.pc) return;                       // alte Verbindung, egal
        if (pc.connectionState === 'connected') this.state = 'ok';
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
          this.state = 'fehler';
          this._scheduleRetry();
        }
      };

      // 1. Angebot erzeugen
      await pc.setLocalDescription(await pc.createOffer());
      // Kurz warten, bis Safari seine eigenen Netzwerkadressen gesammelt hat
      // («ICE-Kandidaten»), damit sie im Angebot mitreisen.
      await waitForIce(pc, 1500);

      // 2. Angebot an MediaMTX schicken
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!res.ok) throw new Error(`MediaMTX antwortet ${res.status}`);
      // MediaMTX nennt im Header «Location» die Adresse dieser Sitzung
      const loc = res.headers.get('Location');
      if (loc) this.session = new URL(loc, this.url).href;

      // 3. Antwort übernehmen -> Video beginnt zu fliessen
      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    } catch (err) {
      console.warn('Video:', err);
      this.state = 'fehler';
      this._scheduleRetry();
    }
  }

  /** Verbindung beenden und bei MediaMTX abmelden. */
  stop() {
    clearTimeout(this._retry);
    if (this.pc) { this.pc.close(); this.pc = null; }
    if (this.session) {
      // Abmelden ist nur höflich; vergessen wir es, räumt MediaMTX selbst auf.
      fetch(this.session, { method: 'DELETE' }).catch(() => {});
      this.session = null;
    }
  }

  _scheduleRetry() {
    clearTimeout(this._retry);
    this._retry = setTimeout(() => this.start(), 2000);   // 2 s warten, dann neu
  }

  /**
   * Messwerte aus der WebRTC-Verbindung lesen. Wird 1x pro Sekunde aufgerufen.
   * Ergebnis z.B. { fps: 30, kbps: 2400, width: 1280, height: 720, bufferMs: 60, lost: 0 }
   */
  async updateStats() {
    if (!this.pc) return this.stats;
    const report = await this.pc.getStats();
    report.forEach((s) => {
      // «inbound-rtp» mit kind=video = der ankommende Videostrom
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        const now = s.timestamp;   // Millisekunden
        let kbps = this.stats.kbps || 0;
        let fps = this.stats.fps || 0;
        if (this._lastBytes !== null && now > this._lastTs) {
          const dt = now - this._lastTs;   // vergangene Zeit in ms
          // Datenrate = zusätzliche Bytes * 8 Bit / vergangene Zeit
          kbps = Math.round(((s.bytesReceived - this._lastBytes) * 8) / dt);
          // Bilder pro Sekunde selbst ausrechnen (nicht jeder Browser liefert den Wert fertig)
          fps = Math.round(((s.framesDecoded || 0) - this._lastFrames) * 1000 / dt);
        }
        this._lastBytes = s.bytesReceived;
        this._lastFrames = s.framesDecoded || 0;
        this._lastTs = now;
        this.stats = {
          fps,
          kbps,
          width: s.frameWidth || 0,
          height: s.frameHeight || 0,
          lost: s.packetsLost || 0,
          // Puffer: wie lange ein Bild im Schnitt wartet, bevor es gezeigt wird.
          // Teil der Gesamtverzögerung (dazu kommen Kamera, Kodierung, Netz).
          bufferMs: s.jitterBufferEmittedCount
            ? Math.round((s.jitterBufferDelay / s.jitterBufferEmittedCount) * 1000)
            : null,
        };
      }
    });
    return this.stats;
  }
}

/** Wartet, bis WebRTC alle eigenen Adressen gesammelt hat (oder bis maxMs vorbei sind). */
function waitForIce(pc, maxMs) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { if (pc.iceGatheringState === 'complete') resolve(); };
    pc.addEventListener('icegatheringstatechange', done);
    setTimeout(resolve, maxMs);   // spätestens dann weitermachen
  });
}
