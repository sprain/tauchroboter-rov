// files.js – Galerie der Fotos und Videos auf der SD-Karte des Pi.
//
// Öffnen: Galerie-Knopf unten rechts. Zeigt alle Dateien aus ~/photos und
// ~/recordings, die neuesten zuerst, mit Vorschau, Datum und Grösse.
// Antippen öffnet eine Datei gross. Dort:
//   IN FOTOS SICHERN – lädt die Datei aufs iPad und öffnet das Teilen-Menü
//                      («Bild/Video sichern» -> Fotos). Grosse Videos brauchen
//                      dafür einen Moment; der Knopf zeigt «LÄDT …», bis es bereit ist.
//   LÖSCHEN          – löscht die Datei auf dem Pi (zweimal tippen zur Sicherheit).
//   ◀ ▶              – vorige/nächste Datei, ÜBERSICHT – zurück zu den Kacheln.
// In der Übersicht: ALLES LÖSCHEN (zweimal tippen) – leert die SD-Karte.
//
// Der Pi stellt dafür bereit (server.py):
//   GET /files                  Liste der Dateien + freier Platz
//   GET /media/<ordner>/<name>  die Datei selbst
//   DELETE /media/<ordner>/<name>

export class PiFiles {
  constructor(els, hooks) {
    this.els = els;          // overlay, grid, title, media, info, save, del, delAll, prev, next, back, close
    this.hooks = hooks;      // click(), toast(text)
    this.files = [];
    this.cur = -1;           // angezeigte Datei (-1 = Übersicht)
    this.blob = null;        // vorgeladene Datei fürs Teilen
    this.loadToken = 0;      // damit ein altes Vorladen kein neues überschreibt
    this.delArmed = false;   // erster Tipp auf LÖSCHEN gemacht?

    els.save.onclick = () => this.save();
    els.del.onclick = () => this.del();
    els.prev.onclick = () => this.show(this.cur - 1);
    els.next.onclick = () => this.show(this.cur + 1);
    els.back.onclick = () => this.showGrid();
    els.close.onclick = () => this.close();
    els.delAll.onclick = () => this.delAll();
    // Tipp auf den dunklen Hintergrund schliesst
    els.overlay.addEventListener('pointerdown', (e) => { if (e.target === els.overlay) this.close(); });
  }

  get isOpen() { return this.els.overlay.classList.contains('show'); }

  async open() {
    this.els.overlay.classList.add('show');
    this.showGrid();
    await this.refresh();
  }

  close() {
    this.els.media.innerHTML = '';   // laufendes Video anhalten
    this.els.overlay.classList.remove('show');
    this.blob = null;
  }

  /** Liste vom Pi holen und Übersicht zeichnen. */
  async refresh() {
    this.els.title.textContent = 'DATEIEN AUF DEM PI · LÄDT …';
    try {
      const res = await fetch('/files');
      const data = await res.json();
      this.files = data.files;
      const total = this.files.reduce((s, f) => s + f.size, 0) / 1e9;
      this.els.title.textContent =
        `DATEIEN AUF DEM PI · ${this.files.length} · ${total.toFixed(1)} GB · ${Math.floor(data.free_gb)} GB FREI`;
    } catch (e) {
      this.els.title.textContent = 'DATEIEN AUF DEM PI · NICHT ERREICHBAR';
      this.files = [];
    }
    this.renderGrid();
  }

  renderGrid() {
    this.els.delAll.style.visibility = this.files.length ? '' : 'hidden';
    const grid = this.els.grid;
    grid.innerHTML = '';
    if (!this.files.length) {
      grid.innerHTML = '<div class="empty">NOCH KEINE FOTOS ODER VIDEOS</div>';
      return;
    }
    this.files.forEach((f, i) => {
      const b = document.createElement('button');
      b.className = 'tile';
      if (f.kind === 'photo') {
        const img = document.createElement('img');
        img.src = f.url; img.loading = 'lazy';      // erst laden, wenn sichtbar
        b.appendChild(img);
      } else {
        const v = document.createElement('video');
        // «#t=0.5»: Safari zeigt das Bild bei 0,5 s als Vorschau
        v.src = f.url + '#t=0.5'; v.muted = true; v.playsInline = true; v.preload = 'metadata';
        b.appendChild(v);
      }
      const cap = document.createElement('span');
      cap.className = 'cap';
      cap.textContent = `${f.kind === 'video' ? '▶ ' : ''}${fmtDate(f.mtime)} · ${fmtSize(f.size)}`;
      b.appendChild(cap);
      b.onclick = () => { this.hooks.click(); this.show(i); };
      grid.appendChild(b);
    });
  }

  showGrid() {
    this.resetDelAll && this.delAllTimer && this.resetDelAll();
    this.cur = -1;
    this.els.media.innerHTML = '';
    this.blob = null;
    this.els.overlay.classList.remove('detail');
  }

  /** Eine Datei gross anzeigen und im Hintergrund fürs Sichern vorladen. */
  show(i) {
    if (!this.files.length) return this.showGrid();
    this.cur = Math.max(0, Math.min(this.files.length - 1, i));
    const f = this.files[this.cur];
    this.els.overlay.classList.add('detail');
    const m = this.els.media;
    m.innerHTML = '';
    const el = document.createElement(f.kind === 'photo' ? 'img' : 'video');
    el.src = f.url;
    if (f.kind === 'video') { el.controls = true; el.playsInline = true; el.muted = true; }
    m.appendChild(el);
    this.els.info.textContent = `${this.cur + 1}/${this.files.length} · ${f.name} · ${fmtSize(f.size)}`;
    this.els.prev.disabled = this.cur === 0;
    this.els.next.disabled = this.cur === this.files.length - 1;
    this.resetDel();
    this.preload(f);
  }

  /** Datei herunterladen, damit «Sichern» sofort das Teilen-Menü öffnen kann.
   *  (Safari erlaubt das Teilen-Menü nur direkt nach einem Tipp – darum muss
   *  die Datei vorher schon da sein.) */
  async preload(f) {
    const token = ++this.loadToken;
    this.blob = null;
    this.els.save.disabled = true;
    this.els.save.textContent = 'LÄDT …';
    try {
      const blob = await (await fetch(f.url)).blob();
      if (token !== this.loadToken) return;            // inzwischen andere Datei gewählt
      this.blob = new File([blob], f.name, { type: f.kind === 'photo' ? 'image/jpeg' : 'video/mp4' });
      this.els.save.disabled = false;
      this.els.save.textContent = 'IN FOTOS SICHERN';
    } catch (e) {
      if (token === this.loadToken) this.els.save.textContent = 'LADEN FEHLGESCHLAGEN';
    }
  }

  async save() {
    const file = this.blob;
    if (!file) return;
    this.hooks.click();
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
      } else {
        // ohne Teilen-Funktion (z.B. am Mac): normaler Download
        const url = URL.createObjectURL(file);
        const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      this.hooks.toast('GESICHERT');
    } catch (e) { /* abgebrochen */ }
  }

  /** Löschen: erster Tipp fragt nach, zweiter Tipp (innert 3 s) löscht. */
  async del() {
    const f = this.files[this.cur];
    if (!f) return;
    if (!this.delArmed) {
      this.delArmed = true;
      this.els.del.textContent = 'WIRKLICH LÖSCHEN?';
      this.els.del.classList.add('armed');
      this.delTimer = setTimeout(() => this.resetDel(), 3000);
      this.hooks.click();
      return;
    }
    this.resetDel();
    try {
      const res = await fetch(`/media/${f.folder}/${encodeURIComponent(f.name)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(res.status);
      this.files.splice(this.cur, 1);
      this.hooks.toast('GELÖSCHT');
      this.renderGrid();
      this.files.length ? this.show(this.cur) : this.showGrid();
      this.refresh();   // freien Platz aktualisieren
    } catch (e) {
      this.hooks.toast('LÖSCHEN FEHLGESCHLAGEN');
    }
  }

  /** Alles löschen: erster Tipp nennt die Anzahl und fragt nach, zweiter Tipp (innert 4 s) löscht. */
  async delAll() {
    const btn = this.els.delAll;
    if (!this.files.length) return;
    if (!this.delAllArmed) {
      this.delAllArmed = true;
      btn.textContent = `${this.files.length} DATEIEN WIRKLICH LÖSCHEN?`;
      btn.classList.add('armed');
      this.delAllTimer = setTimeout(() => this.resetDelAll(), 4000);
      this.hooks.click();
      return;
    }
    this.resetDelAll();
    try {
      const res = await fetch('/files', { method: 'DELETE' });
      const data = await res.json();
      this.hooks.toast(`${data.deleted} GELÖSCHT` + (data.kept ? ' · LAUFENDE AUFNAHME BEHALTEN' : ''));
    } catch (e) {
      this.hooks.toast('LÖSCHEN FEHLGESCHLAGEN');
    }
    this.showGrid();
    this.refresh();
  }

  resetDelAll() {
    clearTimeout(this.delAllTimer);
    this.delAllArmed = false;
    this.els.delAll.textContent = 'ALLES LÖSCHEN';
    this.els.delAll.classList.remove('armed');
  }

  resetDel() {
    clearTimeout(this.delTimer);
    this.delArmed = false;
    this.els.del.textContent = 'LÖSCHEN';
    this.els.del.classList.remove('armed');
  }
}

// 13.12. 14:05
function fmtDate(sec) {
  const d = new Date(sec * 1000), p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}. ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 0.8 MB / 1.2 GB
function fmtSize(b) {
  return b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : (b / 1e6).toFixed(1) + ' MB';
}
