/* Physik des Tauchroboters.
   Koerper-Achsen: X nach rechts, Y nach oben, Z nach hinten (vorne ist -Z). Einheiten: Meter, Kilogramm, Newton, Sekunden.
   Ursprung: Rohrachse, Nullpunkt des 3D-Modells.
   Gerechnet wird mit allen sechs Bewegungen (drei Richtungen, drei Drehungen) samt mitbewegtem Wasser. */
(function (root) {
'use strict';
const G = 9.81, RHO = 998;
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
/* Drehung als Quaternion [x, y, z, w]: Koerper -> Welt */
function rot(q, v) { const u = [q[0], q[1], q[2]], t = mul(cross(u, v), 2); return add(add(v, mul(t, q[3])), cross(u, t)); }
function irot(q, v) { return rot([-q[0], -q[1], -q[2], q[3]], v); }
function qstep(q, w, h) { // w im Koerper
  const [x, y, z, s] = q, a = h / 2;
  const n = [x + a * (s * w[0] + y * w[2] - z * w[1]), y + a * (s * w[1] + z * w[0] - x * w[2]), z + a * (s * w[2] + x * w[1] - y * w[0]), s - a * (x * w[0] + y * w[1] + z * w[2])];
  const l = Math.hypot(...n); return n.map((c) => c / l);
}
function invert(A) { // 6x6, Gauss-Jordan
  const n = 6, M = A.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => +(i === j))]);
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]]; const d = M[i][i];
    for (let j = 0; j < 2 * n; j++) M[i][j] /= d;
    for (let r = 0; r < n; r++) if (r !== i) { const f = M[r][i]; for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[i][j]; }
  }
  return M.map((r) => r.slice(n));
}

/* Schub und Strom des U2 Mini laut Messtabelle des Herstellers. Stufen: 0, 100, ... 500 Mikrosekunden Abstand vom Stopp */
const TAB = {
  12: { vor: [0, .1, .4, .7, 1.0, 1.2], rueck: [0, .1, .3, .5, .7, 1.0], aVor: [0, 1, 2, 4, 7, 9], aRueck: [0, 1, 1, 2, 4, 7] },
  16: { vor: [0, .2, .7, 1.2, 1.7, 2.1], rueck: [0, .1, .3, .7, 1.2, 1.7], aVor: [0, 1, 2, 4, 8, 12], aRueck: [0, 1, 1, 2, 5, 10] },
};
const lin = (t, us) => { const x = clamp(us / 100, 0, 5), i = Math.min(4, Math.floor(x)); return t[i] + (t[i + 1] - t[i]) * (x - i); };
function thrustOf(us, volt) { // us mit Vorzeichen -> [Newton im Stand, Ampere]
  const a = Math.abs(us); if (a < 15) return [0, 0];
  const f = clamp((volt - 12) / 4, -.3, 1.1), d = us > 0 ? ['vor', 'aVor'] : ['rueck', 'aRueck'];
  const v = (k) => lin(TAB[12][k], a) * (1 - f) + lin(TAB[16][k], a) * f;
  return [Math.sign(us) * v(d[0]) * G, v(d[1])];
}
/* Umkehrung: welcher Abstand vom Stopp gibt diesen Schub (Newton, Vorzeichen: + nach oben)? */
function usFor(N, volt) { let a = 0, b = 500; const s = Math.sign(N); for (let i = 0; i < 18; i++) { const m = (a + b) / 2; if (Math.abs(thrustOf(s * m, volt)[0]) < Math.abs(N)) a = m; else b = m; } return b < 15.5 ? 0 : s * b; }
/* Akku 4S 5000 mAh: Ruhespannung je Zelle bei 0, 10, ... 100 % Ladung (uebliche LiPo-Kurve), Kapazitaet mit 10 % Abzug fuer kaltes Wasser, Innenwiderstand samt Kabeln geschaetzt */
const CELL = [3.27, 3.62, 3.71, 3.76, 3.79, 3.83, 3.88, 3.95, 4.02, 4.10, 4.20], CAP = 4.5, RI = .04;
const rest4S = (soc) => { const x = clamp(soc, 0, 1) * 10, i = Math.min(9, Math.floor(x)); return 4 * (CELL[i] + (CELL[i + 1] - CELL[i]) * (x - i)); };
const PROP_C = Math.sqrt(2.1 * G) / 2.9;   // geschaetzt: bei vollem Schub waere bei 2.9 m/s kein Schub mehr uebrig
const SWIRL = .005;                        // geschaetzt: Gegendrehmoment je Newton Schub, in Metern
const MUNK = .5;                           // geschaetzt: abreissende Stroemung nimmt dem Quertreiben die Haelfte des Drehmoments
const MOTOR_T = .15;                       // geschaetzt: Anlaufzeit der Motoren in Sekunden

const THR = [ // vorne ist -Z
  { n: 'Schub links', p: [-.11385, -.020, .036], d: [0, 0, -1], h: 1 },
  { n: 'Schub rechts', p: [.11385, -.020, .036], d: [0, 0, -1], h: -1 },
  { n: 'Hub links', p: [-.11385, .042, -.057], d: [0, 1, 0], h: 1 },
  { n: 'Hub rechts', p: [.11385, .042, -.057], d: [0, 1, 0], h: -1 },
];
const CLEAT = [0, .085, -.012];             // Klampe: hier zieht das Netzwerkkabel

/* Punkte, die Grund und Pfosten beruehren koennen */
const TOUCH = [[-.067, -.148, -.128], [.067, -.148, -.128], [-.067, -.148, .042], [.067, -.148, .042], [0, 0, -.262], [0, 0, .150], [-.15, .0, -.057], [.15, .0, -.057], [-.15, -.02, .036], [.15, -.02, .036], [0, .087, .032], [0, -.098, -.200], [0, .064, -.18]];

function create(D, opt) {
  const S = {
    p: { leadG: 0, leadShift: 0, leadY: D.leadY, cleat: [0, .085, -.012], hubZ: -.057, hubY: .042, schubY: -.020, foam: 0, hold: 0, holdG: 145, fade: 1, lean: false, leanUp: .22, long: false, mix: false, drag: 1, volt: 14.8, batt: false, battFast: 1, light: false, limit: 350, revMax: 500, yawGain: .5, tether: true, tetherLen: 0, cableD: .006, cableNet: 12, cableMass: 47, floats: true, neutral: false, current: [0, 0, 0], anchor: [0, 0, 0] },
    pos: [0, -3, 0], q: [0, 0, 0, 1], v: [0, 0, 0], w: [0, 0, 0],
    cmd: { surge: 0, yaw: 0, heave: 0 }, us: [0, 0, 0, 0], T: [0, 0, 0, 0], amps: [0, 0, 0, 0], ah: 0, soc: 1, amp: 0, ampAvg: 5, t: 0,
    cable: null, cableOut: 0, cableF: [0, 0, 0], sub: 1, contact: 0, ground: () => -1e3, solids: [],
  };
  let M, Mi, cells, dry;
  /* Zusatzteile ausser dem Blei: Hartschaum oben und laengeres Rohr */
  function parts() {
    const L = [], f = S.p.foam / 1000;
    if (f > 0) { const Vf = f / (RHO - 200); L.push({ m: 200 * Vf, V: Vf, r: [0, .068, -.04], foam: 1 }); }
    if (S.p.long) { // Rohr 25.5 statt 22.5 cm: alles hinter dem Rohrende rutscht 3 cm nach hinten
      L.push({ m: .038, V: 285e-6, r: [0, 0, .010], h: .055 });
      L.push({ m: 0, V: 0, r: [0, 0, 0], mz: .75 * .03 });
      const back = D.hull.filter((x) => x[1] > 0).reduce((q, x) => q + x[0] * 1e-6, 0); L.push({ m: 0, V: 0, r: [0, 0, 0], vz: back * .03 });
    }
    return L;
  }
  const sums = () => { let m = D.m0, mz = D.m0 * D.cg0[2], v = S.p._ext0.V, vz = v * S.p._ext0.zV; for (const e of parts()) { m += e.m; mz += e.m * e.r[2] + (e.mz || 0); v += e.V; vz += e.V * e.r[2] + (e.vz || 0); } return { m, mz, v, vz }; };
  /* Lage des Bleis, bei der das ROV waagrecht schwebt: Schwerpunkt genau unter dem Auftriebspunkt */
  S.trimShift = () => { const l = S.p.leadG / 1000, vl = l / 11340, q = sums(), m = q.m + l, v = q.v + vl; return (q.vz / v - q.mz / m) / (l / m - vl / v) - D.leadZ; };
  /* Modell wechseln: Masse, Auftrieb, Flaechen und Thruster-Lage kommen aus den Modelldaten */
  S.setModel = (data) => {
    D = data; let V = 0, zV = 0;
    for (const [v, z] of D.hull) { V += v * 1e-6; zV += v * 1e-6 * z / 1000; }
    for (const e of D.ext) { V += e[0] * 1e-6; zV += e[0] * 1e-6 * e[3] / 1000; }
    S.p._ext0 = { V, zV: zV / V }; Object.assign(S.p, D.thr, { leadY: D.leadY });
  };
  S.setModel(D);
  S.leadFor = (restG) => { const q = sums(); return (RHO * q.v - q.m - restG / 1000) / (1 - RHO / 11340) * 1000; };

  S.rebuild = () => {
    // Umbauten zum Ausprobieren
    CLEAT.splice(0, 3, ...S.p.cleat);
    THR[2].p[2] = THR[3].p[2] = S.p.hubZ; THR[2].p[1] = THR[3].p[1] = S.p.hubY; THR[0].p[1] = THR[1].p[1] = S.p.schubY;
    const lead = S.p.leadG / 1000, lr = [0, S.p.leadY, D.leadZ + S.p.leadShift];
    const extra = [{ m: lead, V: lead / 11340, r: lr }, ...parts()];
    let m = D.m0, mr = mul(D.cg0, D.m0); const I = D.I0.map((r) => r.slice());
    for (const e of extra) {
      m += e.m; mr = add(mr, mul(e.r, e.m)); if (e.mz) mr[2] += e.mz; const r2 = dot(e.r, e.r);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) I[i][j] += e.m * ((i === j ? r2 : 0) - e.r[i] * e.r[j]);
    }
    const cg = mul(mr, 1 / m);
    // Auftriebskoerper: Rumpfscheiben (z, Radius) und Einzelteile
    const buoy = D.hull.map(([v, z, r]) => ({ V: v * 1e-6, r: [0, 0, z / 1000], h: r / 1000 }));
    for (const [v, x, y, z] of D.ext) buoy.push({ V: v * 1e-6, r: [x / 1000, y / 1000, z / 1000], h: .02 });
    if (S.p.long) for (const q of buoy) if (q.h > .03 && q.r[2] > 0) q.r[2] += .03;
    for (const e of extra) if (e.V) buoy.push({ V: e.V, r: e.r, h: e.h || .02 });
    let Vt = 0, cb = [0, 0, 0]; for (const b of buoy) { Vt += b.V; cb = add(cb, mul(b.r, b.V)); } cb = mul(cb, 1 / Vt);
    // Massenmatrix: eigene Masse ...
    M = Array.from({ length: 6 }, () => Array(6).fill(0));
    for (let i = 0; i < 3; i++) { M[i][i] = m; for (let j = 0; j < 3; j++) M[i + 3][j + 3] = I[i][j]; }
    const c = mul(cg, m), K = [[0, c[2], -c[1]], [-c[2], 0, c[0]], [c[1], -c[0], 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { M[i][j + 3] = K[i][j]; M[j + 3][i] = K[i][j]; }
    // ... plus mitbewegtes Wasser, verteilt auf die Teile (Formeln fuer Zylinder und Platten)
    const row = (ax, r) => { const e = [0, 0, 0]; e[ax] = 1; return [...e, ...cross(r, e)]; };
    const am = (ax, r, ma) => { const J = row(ax, r); for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) M[i][j] += ma * J[i] * J[j]; };
    let ama = [0, 0, 0]; const amx = (ax, r, k) => { ama[ax] += k; am(ax, r, k); };
    for (const [v, z] of D.hull) { const k = RHO * v * 1e-6, r = [0, 0, z / 1000]; amx(0, r, .8 * k); amx(1, r, .8 * k); amx(2, r, .12 * k); }
    for (const x of [-.07, .07]) for (const y of [-.12, -.07, -.03, .02]) for (const z of [-.11, -.04, .03]) amx(0, [x, y, z], 2.6 / 24);
    for (const x of [-.04, 0, .04]) for (const z of [-.17, -.1, -.03]) amx(1, [x, -.09, z], 1.2 / 9);
    for (const t of THR) for (let ax = 0; ax < 3; ax++) amx(ax, t.p, .13);
    amx(2, [0, -.085, -.19], .25);
    Mi = invert(M);
    // Widerstand: Schattenflaechen des Modells in 4-cm-Feldern. Beiwerte geschaetzt
    cells = [];
    D.sil.forEach((L, ax) => { for (const [a, u, w, hull] of L) {
      const r = ax === 0 ? [0, u, w] : ax === 1 ? [u, 0, w] : [u, w, 0];
      const cd = ax === 2 ? (hull ? .7 : 1.2) : (hull ? .95 : 1.25);
      cells.push({ ax, k: .5 * RHO * cd * S.p.drag * a * 1e-6, r: r.map((x) => x / 1000) });
    } });
    for (const e of extra) if (e.foam) for (const x of [-.05, .05]) cells.push({ ax: 2, k: .5 * RHO * 1.0 * S.p.drag * .0015, r: [x, .072, 0] });
    if (S.p.long) for (const [ax, y] of [[0, 0], [1, 0]]) cells.push({ ax, k: .5 * RHO * .95 * S.p.drag * .03 * .11, r: [0, y, .11] });
    dry = { m, cg, buoy, V: Vt, cb, cdA: [0, 1, 2].map((ax) => cells.filter((e) => e.ax === ax).reduce((s, e) => s + e.k, 0) / (.5 * RHO)), added: ama, k: G * ((RHO * Vt * cb[1]) - m * cg[1]), net: RHO * Vt - m, lead: lr };
    S.info = dry; S.M = M;
  };

  S.reset = (pos, yaw = 0) => {
    S.pos = pos.slice(); S.q = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]; S.v = [0, 0, 0]; S.w = [0, 0, 0];
    S.us = [0, 0, 0, 0]; S.T = [0, 0, 0, 0]; S.goalY = null; S.sumY = -S.p.holdG / 1000 * G; S.vy = 0; S.oldY = undefined; S.ah = 0; S.t = 0; S.cable = null; S.cableF = [0, 0, 0];
  };

  function wrench(pos, q, v, w, h) {
    let F = [0, 0, 0], N = [0, 0, 0];
    const push = (r, f) => { F = add(F, f); N = add(N, cross(r, f)); };
    const up = irot(q, [0, 1, 0]);                         // «oben» im Koerper
    push(dry.cg, mul(up, -dry.m * G));
    let sub = 0;
    for (const b of dry.buoy) { const y = pos[1] + dot(up, b.r), f = clamp((b.h - y) / (2 * b.h), 0, 1); sub += b.V * f; push(b.r, mul(up, RHO * G * b.V * f)); }
    sub /= dry.V; S.sub = sub;
    // Wasserwiderstand Feld fuer Feld; oertliche Geschwindigkeit samt Drehung
    for (const c of cells) {
      const vl = add(v, cross(w, c.r)), f = [0, 0, 0];
      f[c.ax] = -c.k * sub * (len(vl) + .02) * vl[c.ax]; push(c.r, f);
    }
    if (sub < 1) { push([0, 0, 0], mul(v, -4 * (1 - sub))); N = add(N, mul(w, -.05 * (1 - sub))); }
    THR.forEach((t, i) => {
      const f = S.T[i]; if (!f) return;
      const y = pos[1] + dot(up, t.p); const wet = clamp((-y + .02) / .06, 0, 1);
      const va = dot(add(v, cross(w, t.p)), t.d);
      const T = (f - PROP_C * Math.sqrt(Math.abs(f)) * va) * wet; S.Teff[i] = T;
      push(t.p, mul(t.d, T)); N = add(N, mul(t.d, -t.h * SWIRL * f * wet));
    });
    if (S.p.tether) push(CLEAT, irot(q, S.cableF));
    // Beruehrung mit Grund und Pfosten: weiche Feder mit Reibung
    let hit = 0;
    for (const r of TOUCH) {
      const pw = add(pos, rot(q, r)), g = S.ground(pw[0], pw[2]);
      const touch = (n, d) => {
        const vw = add(rot(q, add(v, cross(w, r))), S.p.current), vn = dot(vw, n);
        const fn = Math.max(0, 1500 * Math.min(d, .1) - 60 * vn); hit = Math.max(hit, fn);
        const vt = add(vw, mul(n, -vn)), s = len(vt), ft = s > 1e-6 ? mul(vt, -Math.min(.6 * fn / s, 40)) : [0, 0, 0];
        push(r, irot(q, add(mul(n, fn), ft)));
      };
      if (pw[1] < g) {
        const e = .1, nx = (S.ground(pw[0] - e, pw[2]) - S.ground(pw[0] + e, pw[2])) / (2 * e), nz = (S.ground(pw[0], pw[2] - e) - S.ground(pw[0], pw[2] + e)) / (2 * e), l = Math.hypot(nx, 1, nz);
        touch([nx / l, 1 / l, nz / l], (g - pw[1]) / l);
      }
      for (const o of S.solids) { // Strecke a-b mit Radius
        const ab = add(o.b, mul(o.a, -1)), t = clamp(dot(add(pw, mul(o.a, -1)), ab) / dot(ab, ab), 0, 1);
        const d = add(pw, mul(add(o.a, mul(ab, t)), -1)), l = len(d);
        if (l < o.r && l > 1e-6) touch(mul(d, 1 / l), o.r - l);
      }
    }
    S.contact = hit;
    return [F, N];
  }
  function deriv(pos, q, v, w) {
    const [F, N] = wrench(pos, q, v, w), nu = [...v, ...w], H = M.map((r) => r.reduce((s, x, i) => s + x * nu[i], 0));
    const p = H.slice(0, 3), L = H.slice(3);
    // Kirchhoff: Kreisel- und Fliehkraefte samt mitbewegtem Wasser
    const munk = cross([dry.added[0] * v[0], dry.added[1] * v[1], dry.added[2] * v[2]], v);
    const a = add(cross(p, w), F), b = add(add(add(cross(L, w), cross(p, v)), mul(munk, -MUNK)), N), rhs = [...a, ...b];
    const n = Mi.map((r) => r.reduce((s, x, i) => s + x * rhs[i], 0));
    return [n.slice(0, 3), n.slice(3)];
  }

  /* Netzwerkkabel: Kette aus 32 Stuecken mit Eigengewicht, Schwimmern auf den letzten 3 m und Wasserwiderstand */
  const NK = 32;
  function cableStep(h) {
    // Dicke, Eigengewicht im Wasser. neutral: alle 1.25 m ein kleiner Schwimmer, der das Gewicht aufhebt, aber selbst bremst
    const KD = S.p.cableD, KNET = S.p.cableNet / 1000 * G, FL = S.p.neutral ? 1.25 : 0, FA = 7e-4 * (KD / .006) ** (4 / 3);
    const end = add(S.pos, rot(S.q, CLEAT)), A = S.p.anchor, dist = len(add(end, mul(A, -1)));
    const want = S.p.tetherLen > 0 ? S.p.tetherLen : clamp(dist * 1.08 + 1.5, 4, 50);
    if (!S.cable) {
      S.cableOut = want; S.cable = [];
      for (let i = 0; i <= NK; i++) { const t = i / NK, x = [0, 1, 2].map((k) => A[k] + (end[k] - A[k]) * t); S.cable.push({ x, o: x.slice(), v: [0, 0, 0] }); }
    }
    S.cableOut += clamp(want - S.cableOut, -1.5 * h, 1.5 * h);
    const L = S.cableOut / NK, C = S.cable, mc = Math.max(.02, (S.p.cableMass / 1000 + RHO * Math.PI / 4 * KD * KD) * L), kn = .5 * RHO * (1.2 * KD + (FL && 1.0 * FA * 1.4 / FL)) * L, kt = .5 * RHO * (.012 * Math.PI * KD + (FL && .8 * FA / FL)) * L;
    // Feder zwischen letztem Kabelpunkt und Klampe
    const last = C[NK], d = add(last.x, mul(end, -1)), l = len(d), vend = add(rot(S.q, add(S.v, cross(S.w, CLEAT))), S.p.current);
    let f = [0, 0, 0];
    const slack = .05;
    if (l > slack) { const n = mul(d, 1 / l), t = Math.max(0, 250 * (l - slack) + 6 * dot(add(last.v, mul(vend, -1)), n)); f = mul(n, Math.min(t, 150)); }
    S.cableF = f;
    for (let i = 1; i <= NK; i++) {
      const c = C[i], a = C[i - 1].x, b = C[Math.min(NK, i + 1)].x; let tg = add(b, mul(a, -1)); tg = mul(tg, 1 / (len(tg) + 1e-9));
      const wet = c.x[1] < 0, up = wet ? FL ? 0 : (S.p.floats && (NK - i) * L < 3 ? (.030 * G - KNET) * L : -KNET * L) : -.4 * L; // 6 Schwimmer zu 15 g auf den letzten 3 m
      let acc = [0, up / mc, 0]; if (i === NK) acc = add(acc, mul(f, -1 / mc));
      let v = add(c.v, mul(acc, h));
      if (wet) {
        const vr = add(v, mul(S.p.current, -1)), vt = dot(vr, tg), t = mul(tg, vt), n = add(vr, mul(t, -1));
        const s = len(n), nn = mul(n, 1 / (1 + kn * (s + .02) * h / mc)), tt = mul(t, 1 / (1 + kt * (Math.abs(vt) + .05) * h / mc)); v = add(add(nn, tt), S.p.current);
      }
      c.o = c.x; c.x = add(c.x, mul(v, h));
      if (c.x[1] > .02 && i > 1) c.x[1] = .02;
      const g = S.ground(c.x[0], c.x[2]) + .01; if (c.x[1] < g) c.x[1] = g;
    }
    C[0].x = A.slice();
    for (let it = 0; it < 12; it++) for (let j = 1; j <= NK; j++) {
      const i = it % 2 ? NK + 1 - j : j;
      const a = C[i - 1], b = C[i], e = add(b.x, mul(a.x, -1)), r = len(e); if (r <= L) continue; // Kabel zieht, aber stoesst nicht
      const g = (r - L) / r; if (i === 1) b.x = add(b.x, mul(e, -g)); else { a.x = add(a.x, mul(e, g / 2)); b.x = add(b.x, mul(e, -g / 2)); }
    }
    for (let i = 1; i <= NK; i++) C[i].v = mul(add(C[i].x, mul(C[i].o, -1)), 1 / h);
  }
  S.Teff = [0, 0, 0, 0];
  /* Kabel zur Ruhe kommen lassen, bevor es losgeht */
  S.settle = () => { if (S.p.tether) for (let i = 0; i < 700; i++) cableStep(1 / 240); };

  S.step = (h) => {
    // Fahrbefehl -> vier Thruster. Drehen: links und rechts gegenlaeufig
    const c = { ...S.cmd }; if (S.p.mix) { c.heave = Math.sign(c.heave) * Math.abs(c.heave) ** .65; /* Schub waechst staerker als der Stickweg: ausgleichen */ const h1 = Math.abs(c.heave), g = 1 - (S.p.limit > 350 ? .7 : .6) * h1; c.surge = clamp(c.surge, -(1 - .85 * h1), g); /* Tiefe hat Vorrang: je mehr auf/ab, desto weniger vorwaerts */ }
    /* Beim Auf- und Abtauchen etwas vorwaerts geben: Die Schub-Thruster sitzen ueber dem Schwerpunkt und druecken die Nase hinunter */
    if (S.p.lean) c.surge = clamp(c.surge + (c.heave > 0 ? S.p.leanUp : .12) * Math.abs(c.heave) * (1 - Math.min(1, 3 * Math.abs(c.surge))), -1, 1);
    /* Tiefe halten, solange der Stick fuer auf/ab losgelassen ist. 1: fester Druck nach unten, ohne Sensor. 2: Regler mit Tiefensensor */
    // Bei Fahrt wird der Druck weggenommen: Schnell gefahren hebt er nur die Nase und haelt die Tiefe trotzdem nicht
    let hub = null; const still = 1 - S.p.fade * Math.min(1, Math.abs(c.surge)) ** 2;
    if (S.p.hold && Math.abs(S.cmd.heave) < .01) {
      if (S.p.hold === 1) hub = -S.p.holdG / 1000 * G * still;
      else {
        const vy = (S.pos[1] - (S.oldY ?? S.pos[1])) / h; S.vy += (vy - S.vy) * Math.min(1, h / .1);
        if (S.goalY === null && Math.abs(S.vy) < .06) S.goalY = S.pos[1];            // erst ausgleiten lassen, dann Tiefe merken
        const e = S.goalY === null ? 0 : clamp(S.goalY - S.pos[1], -.5, .5); S.sumY = clamp(S.sumY + e * 4 * h, -5, 5);
        hub = clamp(14 * e + S.sumY - 22 * S.vy, -7 * still, 9);
      }
    } else { S.goalY = null; S.sumY = -S.p.holdG / 1000 * G; S.vy = S.oldY === undefined ? 0 : (S.pos[1] - S.oldY) / h; }
    S.oldY = S.pos[1];
    const yw = c.yaw * S.p.yawGain; let l = c.surge + yw, r = c.surge - yw; const n = Math.max(1, Math.abs(l), Math.abs(r));
    if (S.p.batt) S.p.volt = rest4S(S.soc) - RI * S.amp; const dead = S.p.batt && S.soc <= 0;
    [l / n, r / n, c.heave, c.heave].forEach((x, i) => {
      const goal = dead ? 0 : i > 1 && hub !== null ? clamp(usFor(hub / 2, S.p.volt), -S.p.limit, S.p.limit) : Math.max(-S.p.revMax, clamp(x, -1, 1) * S.p.limit); S.us[i] += (goal - S.us[i]) * Math.min(1, h / MOTOR_T);
      if (Math.abs(goal) < 1 && Math.abs(S.us[i]) < 12) S.us[i] = 0;
      [S.T[i], S.amps[i]] = thrustOf(S.us[i], S.p.volt); if (!S.T[i]) S.Teff[i] = 0;
    });
    S.amp = dead ? 0 : S.amps[0] + S.amps[1] + S.amps[2] + S.amps[3] + .8 + (S.p.light ? 1.6 : 0);   // 0.8 A Raspberry Pi und Kamera, 1.6 A Lampen: geschaetzt
    S.ah += S.amp * h / 3600; S.ampAvg += (S.amp - S.ampAvg) * h / 30;
    if (S.p.batt) S.soc = Math.max(0, S.soc - S.amp * h * S.p.battFast / 3600 / CAP);
    if (S.p.tether) cableStep(h); else { S.cable = null; S.cableF = [0, 0, 0]; }
    const [a1, b1] = deriv(S.pos, S.q, S.v, S.w), hh = h / 2;                    // Mittelpunktverfahren
    const vm = add(S.v, mul(a1, hh)), wm = add(S.w, mul(b1, hh)), qm = qstep(S.q, S.w, hh), pm = add(S.pos, mul(add(rot(S.q, S.v), S.p.current), hh));
    const [a2, b2] = deriv(pm, qm, vm, wm);
    S.pos = add(S.pos, mul(add(rot(qm, vm), S.p.current), h)); S.q = qstep(S.q, wm, h);
    S.v = add(S.v, mul(a2, h)); S.w = add(S.w, mul(b2, h)); S.t += h;
  };
  /* Anzeigewerte: Nicken (+ = Nase hoch), Rollen (+ = nach rechts), Kurs */
  S.angles = () => {
    const f = rot(S.q, [0, 0, -1]), r = rot(S.q, [1, 0, 0]), u = rot(S.q, [0, 1, 0]), g = 180 / Math.PI;
    return { pitch: Math.asin(clamp(f[1], -1, 1)) * g, roll: Math.atan2(-r[1], u[1]) * g, yaw: (Math.atan2(f[0], -f[2]) * g + 360) % 360 };
  };
  S.velWorld = () => add(rot(S.q, S.v), S.p.current);
  S.p.leadG = S.leadFor(100); S.p.leadShift = S.trimShift(); S.rebuild();
  return S;
}
root.ROVPhysics = { create, rest4S, CAP, thrustOf, THR, CLEAT, TAB, rot, irot, add, mul, len, G, RHO };
})(typeof window === 'undefined' ? globalThis : window);
