// gallery.js – Galerie für Fotos und Videos, die das iPad selbst gemacht hat.
//
// Was sie tut:
//   - Jede neue iPad-Datei kommt als kleines Vorschaubild in eine Leiste unten im Bild.
//   - Antippen öffnet die Datei gross (Foto oder abspielbares Video).
//   - Dort: SICHERN (Teilen-Menü -> «Bild/Video sichern» = in Fotos), VERWERFEN,
//     ◀ ▶ zur vorigen/nächsten Datei, ZURÜCK.
//
// Damit nichts verloren geht, wenn die Seite neu geladen wird (z.B. über TEST),
// liegen die Dateien zusätzlich in der Datenbank des Browsers (IndexedDB).
// Das ist ein Speicher, der zur Bedienseite gehört und ein Neuladen übersteht.
// Erst nach SICHERN oder VERWERFEN wird die Datei dort gelöscht.

// ----- kleine Hilfen für die Browser-Datenbank -----
const DB_NAME = 'rov-gallery', STORE = 'files';
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbDo(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const out = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(out && out.result);
    tx.onerror = () => reject(tx.error);
  });
}

export class Gallery {
  /**
   * @param {object} els  die HTML-Elemente: strip, viewer, media, info, save, drop, prev, next, close
   * @param {object} hooks  Funktionen für Töne/Meldungen: click(), toast(text)
   */
  constructor(els, hooks) {
    this.els = els;
    this.hooks = hooks;
    this.items = [];        // { id, file, url } – älteste zuerst
    this.open = -1;         // welche Datei gross angezeigt wird (-1 = keine)
    els.save.onclick = () => this.save();
    els.drop.onclick = () => this.drop();
    els.prev.onclick = () => this.show(this.open - 1);
    els.next.onclick = () => this.show(this.open + 1);
    els.close.onclick = () => this.close();
    // Tipp auf den dunklen Hintergrund schliesst die Ansicht
    els.viewer.addEventListener('pointerdown', (e) => { if (e.target === els.viewer) this.close(); });
    this.restore();
  }

  get count() { return this.items.length; }

  /** Gespeicherte Dateien nach dem Neuladen der Seite wieder anzeigen. */
  async restore() {
    try {
      const rows = await dbDo('readonly', (s) => s.getAll());
      for (const r of (rows || []).sort((a, b) => a.id - b.id)) {
        const file = new File([r.blob], r.name, { type: r.type });
        this.items.push({ id: r.id, file, url: URL.createObjectURL(file) });
      }
      this.render();
    } catch (e) { console.warn('Galerie:', e); }
  }

  /** Neue Datei aufnehmen (Foto oder Video vom iPad). */
  async add(file) {
    const item = { id: Date.now() + Math.random(), file, url: URL.createObjectURL(file) };
    this.items.push(item);
    this.render();
    try {
      await dbDo('readwrite', (s) => s.put({ id: item.id, name: file.name, type: file.type, blob: file }));
    } catch (e) { console.warn('Galerie: nicht gespeichert', e); }
  }

  /** Eine Datei aus Liste und Datenbank entfernen. */
  async remove(i) {
    const [item] = this.items.splice(i, 1);
    if (!item) return;
    URL.revokeObjectURL(item.url);
    try { await dbDo('readwrite', (s) => s.delete(item.id)); } catch (e) { /* egal */ }
  }

  /** Datei gross anzeigen. */
  show(i) {
    if (!this.items.length) return this.close();
    this.open = Math.max(0, Math.min(this.items.length - 1, i));
    const { file, url } = this.items[this.open];
    const isImg = file.type.startsWith('image');
    const m = this.els.media;
    m.innerHTML = '';
    const el = document.createElement(isImg ? 'img' : 'video');
    el.src = url;
    if (!isImg) { el.controls = true; el.playsInline = true; el.autoplay = true; el.muted = true; }
    m.appendChild(el);
    const mb = file.size / 1e6;
    this.els.info.textContent = `${isImg ? 'FOTO' : 'VIDEO'} ${this.open + 1}/${this.items.length} · ${mb < 10 ? mb.toFixed(1) : mb.toFixed(0)} MB · ${file.name}`;
    this.els.prev.disabled = this.open === 0;
    this.els.next.disabled = this.open === this.items.length - 1;
    this.els.viewer.classList.add('show');
    this.render();
  }

  close() {
    this.open = -1;
    this.els.media.innerHTML = '';   // Video anhalten
    this.els.viewer.classList.remove('show');
    this.render();
  }

  /** Angezeigte Datei sichern: Teilen-Menü -> «Bild/Video sichern» -> Fotos. */
  async save() {
    const i = this.open;
    const item = this.items[i];
    if (!item) return;
    this.hooks.click();
    try {
      if (navigator.canShare && navigator.canShare({ files: [item.file] })) {
        await navigator.share({ files: [item.file] });
      } else {
        // Browser ohne Teilen-Funktion (z.B. am Mac): normaler Download
        const a = Object.assign(document.createElement('a'), { href: item.url, download: item.file.name });
        document.body.appendChild(a); a.click(); a.remove();
      }
    } catch (e) {
      return;   // im Teilen-Menü abgebrochen: Datei bleibt
    }
    await this.remove(i);
    this.hooks.toast('GESICHERT');
    this.items.length ? this.show(i) : this.close();   // gleich die nächste zeigen
  }

  /** Angezeigte Datei verwerfen (endgültig löschen). */
  async drop() {
    const i = this.open;
    if (!this.items[i]) return;
    this.hooks.click();
    await this.remove(i);
    this.hooks.toast('VERWORFEN');
    this.items.length ? this.show(i) : this.close();
  }

  /** Leiste mit Vorschaubildern neu zeichnen. */
  render() {
    const strip = this.els.strip;
    strip.innerHTML = '';
    this.items.forEach((item, i) => {
      const b = document.createElement('button');
      b.className = 'thumb' + (i === this.open ? ' on' : '');
      const isImg = item.file.type.startsWith('image');
      const el = document.createElement(isImg ? 'img' : 'video');
      el.src = item.url;
      if (!isImg) {
        el.muted = true; el.playsInline = true; el.preload = 'metadata';
        // erstes Bild des Videos als Vorschau zeigen
        el.addEventListener('loadedmetadata', () => { el.currentTime = Math.min(0.5, el.duration || 0); }, { once: true });
        const tag = document.createElement('span'); tag.textContent = '▶'; b.appendChild(tag);
      }
      b.prepend(el);
      b.onclick = () => { this.hooks.click(); this.show(i); };
      strip.appendChild(b);
    });
    strip.classList.toggle('show', this.items.length > 0);
  }
}
