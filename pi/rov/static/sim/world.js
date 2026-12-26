/* See, ROV-Modell und Kabel zeichnen (three.js) */
(function () {
'use strict';
const T = THREE, C3 = (h) => new T.Color(h);
/* Farben im Bildschirmraum rechnen: einfacher und auf jedem Geraet gleich */
T.ColorManagement.enabled = false;

/* ---------- Seegrund ---------- */
const PROF = [[-30, 6], [0, .9], [6, -1.4], [16, -4.6], [30, -6.2], [48, -13.5], [70, -20], [110, -23], [150, -20], [175, -6]];
const BOAT = [0, -112];
function ground(x, z) {
  const d = 10 - z + Math.sin(x * .07) * 2.5; let i = 0; while (i < PROF.length - 2 && d > PROF[i + 1][0]) i++;
  const [a, h] = PROF[i], [b, g] = PROF[i + 1], t = Math.max(0, Math.min(1, (d - a) / (b - a))), s = t * t * (3 - 2 * t) * .5 + t * .5;
  const n = .28 * Math.sin(x * .55 + z * .2) * Math.sin(z * .47 - x * .13) + .1 * Math.sin(x * 1.7 + 1.3) * Math.sin(z * 1.45) + .02 * Math.sin(x * 5.1 + z) * Math.sin(z * 4.6);
  const side = Math.max(0, Math.abs(x) - 52); let y = h + (g - h) * s + n + side * side * .02; if (z < -60) y = Math.min(y, -2.5); /* draussen kein Land */
  /* Untiefe mitten im See, wo das Boot liegt: 10 bis 15 m tief */
  const r = Math.hypot(x - BOAT[0], z - BOAT[1]); if (r < 48) { const k = Math.max(0, Math.min(1, (48 - r) / 24)), w = k * k * (3 - 2 * k); y += (-12.6 + 2 * Math.sin(x * .11 + .4) * Math.cos(z * .09) + n - y) * w; }
  return y;
}
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, rr = (a, b) => a + (b - a) * rnd();

/* ---------- Wasser: Licht nimmt mit der Tiefe ab, Sicht mit der Entfernung ---------- */
const U = {
  uT: { value: 0 }, uK: { value: new T.Vector3(.16, .075, .14) }, uC: { value: new T.Vector3(.12, .06, .1) }, uW: { value: C3(0x9ccf8e) },
  uL: { value: [new T.Vector3(), new T.Vector3()] }, uLd: { value: new T.Vector3(0, 0, -1) }, uLi: { value: 0 },
};
const WATER = `
uniform float uT; uniform vec3 uK, uC, uW, uL[2], uLd; uniform float uLi;
vec3 inscatter(vec3 dir, float dep){ return uW * exp(-uK*max(dep,0.)*1.05) * mix(.42, 1.2, smoothstep(-.8,.7,dir.y)); }
float caust(vec2 p){ p*=1.6; float a=0.; for(int i=0;i<3;i++){ float t=uT*(.5+.13*float(i)); p=mat2(.8,.6,-.6,.8)*p*1.18; a+=abs(sin(p.x+sin(p.y*1.3+t)*1.1)+sin(p.y*1.1+cos(p.x*.9-t)*1.2)); } return pow(max(0.,1.-a*.33),3.)*2.2; }
vec3 water(vec3 c, vec3 base, vec3 w, vec3 cam){
  float dep = max(0., -w.y); vec3 gn = normalize(cross(dFdx(w), dFdy(w)));
  c *= exp(-uK*dep);
  if (w.y<0.) c *= 1. + caust(w.xz + w.y*.25)*exp(-dep*.22)*abs(gn.y)*.9;
  if (uLi>0.) for(int i=0;i<2;i++){ vec3 L=uL[i]-w; float d=length(L); L/=d; float cone=smoothstep(.45,.85,dot(-L,uLd));
    c += base*uLi*cone*abs(dot(gn,L))/(d*d+.6)*exp(-uC*d); }
  vec3 V=w-cam; float D=length(V), hi=max(w.y,cam.y), lo=min(w.y,cam.y);
  float under = lo>=0. ? 0. : hi<=0. ? 1. : -lo/max(hi-lo,1e-4);
  vec3 tr=exp(-uC*D*under); return c*tr + inscatter(V/D, max(0.,-cam.y))*(1.-tr);
}`;
function wet(m, vertex) {
  m.fog = false;
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, U);
    s.vertexShader = s.vertexShader.replace('#include <fog_pars_vertex>', 'varying vec3 vW; uniform float uT;').replace('#include <begin_vertex>', '#include <begin_vertex>\n' + (vertex || ''))
      .replace('#include <fog_vertex>', 'vec4 ww=vec4(transformed,1.);\n#ifdef USE_INSTANCING\nww=instanceMatrix*ww;\n#endif\nvW=(modelMatrix*ww).xyz;');
    s.fragmentShader = s.fragmentShader.replace('#include <fog_pars_fragment>', 'varying vec3 vW;' + WATER)
      .replace('#include <fog_fragment>', 'gl_FragColor.rgb = water(gl_FragColor.rgb, diffuseColor.rgb, vW, cameraPosition);');
  };
  m.customProgramCacheKey = () => 'wet' + (vertex || ''); return m;
}
const lam = (o, v) => wet(new T.MeshLambertMaterial(o), v);

/* ---------- ROV aus dem 3D-Modell ---------- */
function meshGroups(MESH) {
  const bin = Uint8Array.from(atob(MESH.b64), (c) => c.charCodeAt(0)).buffer, groups = {}, K = MESH.k || 5e4;
  for (const [color, tag, org, off, nv, ni] of MESH.parts) {
    const p = new Int16Array(bin, off, nv * 3), ix = new Uint16Array(bin.slice(off + nv * 6, off + nv * 6 + ni * 2)), key = tag + '|' + color + (/hub|schub|blei/.test(tag) ? org.join() : '');
    const g = groups[key] ||= { tag, color, org, pos: [], nor: [] };
    // Kanten scharf, Rundungen weich: Normalen nur ueber flache Knicke mitteln
    const fn = [], at = new Map(), P = (i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
    for (let f = 0; f < ni; f += 3) {
      const [a, b, c] = [P(ix[f]), P(ix[f + 1]), P(ix[f + 2])], u = b.map((x, i) => x - a[i]), v = c.map((x, i) => x - a[i]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...n) || 1; fn.push([n[0] / l, n[1] / l, n[2] / l, l]);
      for (const q of [a, b, c]) { const k = q.join(); (at.get(k) || at.set(k, []).get(k)).push(f / 3); }
    }
    for (let i = 0; i < ni; i++) {
      const q = P(ix[i]), me = fn[(i / 3) | 0]; let n = [0, 0, 0];
      for (const f of at.get(q.join())) { const o = fn[f]; if (o[0] * me[0] + o[1] * me[1] + o[2] * me[2] > .8) for (let k = 0; k < 3; k++) n[k] += o[k] * o[3]; }
      const l = Math.hypot(...n) || 1; g.pos.push(q[0] / K, q[1] / K, q[2] / K); g.nor.push(n[0] / l, n[1] / l, n[2] / l);
    }
  }
  return Object.values(groups);
}
function buildRov(MESH) {
  const rov = new T.Group(), groups = meshGroups(MESH), props = []; let lead, dome, hubg, schubg;
  const tube = [];
  for (const g of groups) {
    const geo = new T.BufferGeometry(); geo.setAttribute('position', new T.Float32BufferAttribute(g.pos, 3)); geo.setAttribute('normal', new T.Float32BufferAttribute(g.nor, 3));
    const m = lam({ color: g.color, side: T.DoubleSide }); if (g.tag === 'kuppel') { m.transparent = true; m.opacity = .28; m.depthWrite = false; }
    const o = new T.Mesh(geo, m); o.position.set(...g.org.map((x) => x / 1000)); rov.add(o);
    if (g.tag === 'kuppel') { o.renderOrder = 3; dome = o; } if (g.tag === 'rohr') tube.push(m); if (g.tag === 'blei') lead = o; if (g.tag === 'hubg') hubg = o; if (g.tag === 'schubg') schubg = o;
    if (g.tag === 'hub' || g.tag === 'schub') { (props[(g.tag === 'schub' ? 0 : 2) + (g.org[0] < 0 ? 0 : 1)] = o).userData.axis = g.tag === 'schub' ? 'z' : 'y'; }
  }
  const lamps = [-1, 1].map((s) => { const l = new T.Mesh(new T.CylinderGeometry(.018, .022, .035, 20).rotateX(Math.PI / 2), wet(new T.MeshBasicMaterial({ color: 0xfff6d8 }))); l.position.set(s * .1, .075, -.13); l.visible = false; rov.add(l); return l; });
  return { rov, props, lead, hubg, schubg, lamps, dome, glass(on) { for (const m of tube) { m.transparent = on; m.opacity = on ? .22 : 1; m.depthWrite = !on; m.needsUpdate = true; } } };
}

/* ---------- Landschaft ---------- */
function buildLake(scene, solids) {
  // Boden
  const g = new T.PlaneGeometry(150, 215, 220, 300).rotateX(-Math.PI / 2); g.translate(0, 0, -72); const p = g.attributes.position, col = [], A = C3(0xb9a87a), B = C3(0x7d7a55), D = C3(0x5f5c46), E = C3(0x48692f), c = new T.Color();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), z = p.getZ(i), y = ground(x, z); p.setY(i, y); const n = .5 + .5 * Math.sin(x * .8 + Math.sin(z * .6) * 2) * Math.sin(z * .7);
    if (y > .35) c.copy(E); else c.copy(A).lerp(B, Math.min(1, Math.max(0, (-y - 1) / 6 + n * .35 - .2))).lerp(D, Math.min(1, Math.max(0, (-y - 8) / 10)));
    c.multiplyScalar(.86 + .28 * rnd()); col.push(c.r, c.g, c.b);
  }
  g.setAttribute('color', new T.Float32BufferAttribute(col, 3)); g.computeVertexNormals(); scene.add(new T.Mesh(g, lam({ vertexColors: true })));
  const dummy = new T.Object3D(), put = (geo, mat, n, f) => { const m = new T.InstancedMesh(geo, mat, n); let k = 0; for (let t = 0; t < n * 12 && k < n; t++) if (f(dummy, k)) { dummy.updateMatrix(); m.setMatrixAt(k, dummy.matrix); m.setColorAt(k, c); k++; } m.count = k; m.frustumCulled = false; scene.add(m); return m; };
  // Steine
  const rock = new T.IcosahedronGeometry(1, 2), rp = rock.attributes.position; for (let i = 0; i < rp.count; i++) { const v = new T.Vector3().fromBufferAttribute(rp, i), s = 1 + .16 * Math.sin(v.x * 4 + 1) * Math.cos(v.y * 3.1) + .12 * Math.sin(v.z * 5.3 + v.x * 2); rp.setXYZ(i, v.x * s, v.y * s * .72, v.z * s); } rock.computeVertexNormals();
  const cl = [[-3.2, -13], [-2.3, -14.1], [3.8, -17], [5.6, -24], [-5, -27], [-6.2, -26], [1.8, -33], [7, -40], [-3, -44], [2.5, -52]];
  put(rock, lam({}), 44, (o, k) => {
    const near = k < cl.length, x = near ? cl[k][0] : rr(-34, 34), z = near ? cl[k][1] : rr(-95, 0), s = near ? rr(.45, 1) : rr(.25, 1.1); if (!near && Math.abs(x) < 2.5 && z > -14) return false;
    const y = ground(x, z); o.position.set(x, y + s * .12, z); o.rotation.set(rr(-.3, .3), rr(0, 6), rr(-.3, .3)); o.scale.setScalar(s); c.setHSL(rr(.1, .2), rr(.06, .16), rr(.38, .56));
    solids.push({ a: [x, y + s * .05, z], b: [x, y + s * .06, z], r: s * .86 }); return true;
  });
  put(rock, lam({}), 900, (o) => { const x = rr(-16, 16), z = rr(-60, 7), s = rr(.02, .11); o.position.set(x, ground(x, z) + s * .2, z); o.rotation.set(rr(0, 6), rr(0, 6), 0); o.scale.setScalar(s); c.setHSL(rr(.08, .18), rr(.06, .2), rr(.35, .62)); return true; });
  // Wasserpflanzen: schmale Blaetter, die sich wiegen
  const blade = new T.PlaneGeometry(.045, 1, 1, 7).translate(0, .5, 0), bp = blade.attributes.position; for (let i = 0; i < bp.count; i++) bp.setX(i, bp.getX(i) * (1.1 - bp.getY(i) * .9));
  const sway = 'float hh=position.y; vec3 ip=vec3(instanceMatrix[3][0],0.,instanceMatrix[3][2]); transformed.x+=sin(uT*.9+ip.x*1.3+hh*2.5)*hh*hh*.22; transformed.z+=cos(uT*.7+ip.z*1.7+hh*2.)*hh*hh*.18;';
  const beds = [[-4, -9], [5, -11], [-7, -17], [8, -20], [-2.5, -21], [4, -28], [-9, -30], [12, -14], [-13, -12]];
  put(blade, lam({ side: T.DoubleSide }, sway), 2600, (o) => { const b = beds[(rnd() * beds.length) | 0], a = rr(0, 6.3), r = Math.sqrt(rnd()) * 2.6, x = b[0] + Math.cos(a) * r, z = b[1] + Math.sin(a) * r, y = ground(x, z); if (y < -9 || Math.abs(x) < 1) return false; o.position.set(x, y - .02, z); o.rotation.set(0, rr(0, 6), 0); o.scale.set(rr(.6, 1.3), rr(.35, 1.7), 1); c.setHSL(rr(.2, .3), rr(.4, .62), rr(.42, .62)); return true; });
  // Baumstamm
  const wood = lam({ color: 0x6b5238 }), cyl = (a, b, r1, r2, m) => { const va = new T.Vector3(...a), vb = new T.Vector3(...b), o = new T.Mesh(new T.CylinderGeometry(r2, r1, va.distanceTo(vb), 12), m || wood); o.position.copy(va).lerp(vb, .5); o.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), vb.clone().sub(va).normalize()); scene.add(o); solids.push({ a, b, r: Math.max(r1, r2) + .01 }); return o; };
  const gy = (x, z, d) => [x, ground(x, z) + d, z];
  cyl(gy(-6, -20, .15), gy(-1.2, -23.5, .55), .24, .13); cyl(gy(-3.4, -21.9, .35), gy(-2.6, -20.6, 1.3), .07, .025); cyl(gy(-2.4, -22.6, .45), gy(-2.9, -23.9, 1.2), .06, .02);
  // Altes Ruderboot auf 12 Metern
  const bx = 2.5, bz = -38, by = ground(bx, bz), hull = [], N = 18; const sec = (t) => { const w = .72 * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(t * 2 - 1.08), 2.6)), .7) + .02, k = .42 + .16 * Math.pow(t * 2 - 1, 2); return [-1, -.8, -.35, 0, .35, .8, 1].map((s, i) => [s * w, [k, .16, .02, -.02, .02, .16, k][i], (t - .5) * 3.6]); };
  for (let i = 0; i < N; i++) { const a = sec(i / N), b = sec((i + 1) / N); for (let j = 0; j < 6; j++) hull.push(...a[j], ...b[j], ...a[j + 1], ...a[j + 1], ...b[j], ...b[j + 1]); }
  const hg = new T.BufferGeometry(); hg.setAttribute('position', new T.Float32BufferAttribute(hull, 3)); hg.computeVertexNormals(); const boat = new T.Group(); boat.add(new T.Mesh(hg, lam({ color: 0x7e6a4b, side: T.DoubleSide, flatShading: true })));
  for (const z of [-.75, .2, 1.05]) { const s = new T.Mesh(new T.BoxGeometry(1.25, .035, .24), lam({ color: 0x8f7a56 })); s.position.set(0, .3, z); boat.add(s); }
  boat.position.set(bx, by + .06, bz); boat.rotation.set(.05, .7, .22); scene.add(boat); boat.updateMatrixWorld(); const bw = (x, y, z) => new T.Vector3(x, y, z).applyMatrix4(boat.matrixWorld).toArray();
  for (const s of [-1, 1]) solids.push({ a: bw(s * .58, .3, -1.1), b: bw(s * .58, .3, 1.2), r: .13 }); solids.push({ a: bw(0, .05, -1.6), b: bw(0, .05, 1.6), r: .14 });
  // Steg
  const plank = lam({ color: 0xa38a63 }), post = lam({ color: 0x6f5a3e });
  for (let i = 0; i < 40; i++) { const o = new T.Mesh(new T.BoxGeometry(1.7, .04, .27), plank); o.position.set(0, .5, 9.4 - i * .3); scene.add(o); }
  for (let z = 8; z >= -2.2; z -= 2.5) for (const x of [-.75, .75]) cyl([x, ground(x, z) - .3, z], [x, .75, z], .08, .08, post);
  const reel = new T.Mesh(new T.CylinderGeometry(.16, .16, .2, 24).rotateZ(Math.PI / 2), lam({ color: 0x2f6fb3 })); reel.position.set(.3, .7, -1.9); scene.add(reel);
  // Fische: Egli-Schwarm und ein Hecht beim Boot
  const fishGeo = (L, H, W) => { const v = [], ring = 8, st = 9, pr = (t) => Math.pow(Math.sin(Math.PI * Math.pow(t, .75)), .8) * (1 - .25 * t) + .05; for (let i = 0; i < st; i++) for (let j = 0; j < ring; j++) { const q = (a, b) => { const t = a / st, an = b / ring * 6.283; return [Math.sin(an) * W * pr(t), Math.cos(an) * H * pr(t), (t - .5) * L]; }; const a = q(i, j), b = q(i + 1, j), d = q(i, j + 1), e = q(i + 1, j + 1); v.push(...a, ...b, ...d, ...d, ...b, ...e); }
    const z = L / 2; v.push(0, 0, z * .85, 0, H * 1.1, z * 1.35, 0, 0, z * 1.15, 0, 0, z * .85, 0, 0, z * 1.15, 0, -H * 1.1, z * 1.35, 0, H * .7, -z * .2, 0, H * 1.7, z * .05, 0, H * .5, z * .45); const g = new T.BufferGeometry(); g.setAttribute('position', new T.Float32BufferAttribute(v, 3)); g.computeVertexNormals(); return g; };
  const wig = (k, L) => `transformed.x+=sin(uT*${k}.+position.z*${(5 / L).toFixed(1)})*.05*${L.toFixed(2)}*(position.z/${L.toFixed(2)}+.5);`;
  const stripes = (m, f, k) => { const o = m.onBeforeCompile; m.onBeforeCompile = (s) => { o(s); s.vertexShader = s.vertexShader.replace('varying vec3 vW;', 'varying vec3 vW; varying vec3 vO;').replace('#include <begin_vertex>', 'vO=position;\n#include <begin_vertex>'); s.fragmentShader = s.fragmentShader.replace('varying vec3 vW;', 'varying vec3 vW; varying vec3 vO;').replace('#include <color_fragment>', '#include <color_fragment>\n' + f); }; m.customProgramCacheKey = () => k; return m; };
  const egli = new T.InstancedMesh(fishGeo(.22, .04, .02), stripes(lam({ color: 0x9aa35c, side: T.DoubleSide }, wig(9, .22)), 'diffuseColor.rgb*=mix(.45,1.,smoothstep(-.1,.35,sin(vO.z*165.)))*mix(1.25,.8,smoothstep(-.03,.04,vO.y));', 'egli'), 34); egli.frustumCulled = false; scene.add(egli);
  const school = Array.from({ length: 34 }, () => ({ a: rr(-.5, .5), r: rr(-.7, .7), h: rr(-.5, .5), s: rr(.7, 1.25), w: rr(0, 6) }));
  const hecht = new T.Mesh(fishGeo(1.05, .085, .055), stripes(lam({ color: 0x76804a, side: T.DoubleSide }, wig(2, 1.05)), 'diffuseColor.rgb*=.75+.6*step(.62,sin(vO.z*60.+sin(vO.y*70.)*1.5)*.5+.5)*step(-.05,vO.y);', 'hecht')); scene.add(hecht);
  // Mitten im See: Steine, Felchen am Grund, Boot
  put(rock, lam({}), 26, (o) => { const x = BOAT[0] + rr(-24, 24), z = BOAT[1] + rr(-24, 24), s = rr(.2, .8), y = ground(x, z); o.position.set(x, y + s * .1, z); o.rotation.set(rr(-.3, .3), rr(0, 6), rr(-.3, .3)); o.scale.setScalar(s); c.setHSL(rr(.1, .2), rr(.06, .16), rr(.38, .56)); solids.push({ a: [x, y + s * .05, z], b: [x, y + s * .06, z], r: s * .86 }); return true; });
  put(rock, lam({}), 500, (o) => { const x = BOAT[0] + rr(-20, 20), z = BOAT[1] + rr(-20, 20), s = rr(.02, .1); o.position.set(x, ground(x, z) + s * .2, z); o.rotation.set(rr(0, 6), rr(0, 6), 0); o.scale.setScalar(s); c.setHSL(rr(.08, .18), rr(.06, .2), rr(.35, .62)); return true; });
  const NF = 11, felchen = new T.InstancedMesh(fishGeo(.4, .046, .026), stripes(lam({ color: 0xd3dcd8, side: T.DoubleSide }, wig(5, .4)), 'diffuseColor.rgb*=mix(1.25,.5,smoothstep(.0,.035,vO.y))*mix(1.,.6,step(.19,abs(vO.z)));', 'felchen'), NF); felchen.frustumCulled = false; scene.add(felchen);
  const fel = Array.from({ length: NF }, (_, i) => ({ a: i / NF * 1.5 + rr(-.05, .05), r: rr(-1.1, 1.1), h: rr(.25, 1.1), s: rr(.8, 1.15), w: rr(0, 6) }));
  /* Manuels Boot, Ockelbo C18, aus seinem 3D-Modell. Bug zeigt nach -Z, Wasserlinie bei 0 */
  const skiff = new T.Group();
  if (window.BOOT_MESH || typeof BOOT_MESH !== 'undefined') for (const g of meshGroups(BOOT_MESH)) {
    const geo = new T.BufferGeometry(); geo.setAttribute('position', new T.Float32BufferAttribute(g.pos, 3)); geo.setAttribute('normal', new T.Float32BufferAttribute(g.nor, 3));
    const m = lam({ color: g.color, side: T.DoubleSide }); if (g.tag === 'glas') { m.transparent = true; m.opacity = .3; m.depthWrite = false; } const o = new T.Mesh(geo, m); if (g.tag === 'glas') o.renderOrder = 3; skiff.add(o);
  }
  skiff.position.set(BOAT[0], 0, BOAT[1]); scene.add(skiff);
  for (const [s, y, f] of [[-.7, -.12, -1.2], [-.36, -.2, -2.1], [0, -.27, -2.7], [.36, -.2, -2.1], [.7, -.12, -1.2]]) solids.push({ a: [BOAT[0] + s, y + .42, BOAT[1] + f], b: [BOAT[0] + s, y + .42, BOAT[1] + 2.2], r: .42 }); solids.push({ a: [BOAT[0], .2, BOAT[1] + 2.9], b: [BOAT[0], -.42, BOAT[1] + 2.95], r: .13 });
  // Ufer links und rechts und Baeume, damit das Land vom Boot aus nicht abbricht
  for (const s of [-1, 1]) { const u = new T.PlaneGeometry(230, 50, 60, 12).rotateX(-Math.PI / 2); u.translate(s * 188, 0, 24); const q = u.attributes.position; for (let i = 0; i < q.count; i++) { const x = q.getX(i), z = q.getZ(i) + 7 * Math.sin(Math.abs(x) * .035); q.setY(i, Math.max(-3, (z - 7) * .24) + .5 * Math.sin(x * .2)); } u.computeVertexNormals(); scene.add(new T.Mesh(u, lam({ color: 0x48692f }))); }
  const tree = (geo, col, n) => put(geo, lam({}), n, (o) => { const x = rr(-290, 290), z = rr(20, 46); if (Math.abs(x) < 5) return false; const s = rr(.7, 1.5); o.position.set(x, 2.4, z); o.rotation.set(0, rr(0, 6), 0); o.scale.set(s, s * rr(.85, 1.2), s); c.setHex(col).multiplyScalar(rr(.75, 1.15)); return true; });
  tree(new T.ConeGeometry(2, 9, 9).translate(0, 4.6, 0), 0x24382a, 130); tree(new T.IcosahedronGeometry(2.7, 1).scale(1, 1.15, 1).translate(0, 3.6, 0), 0x3a5029, 170);
  // Oberflaeche
  const surf = new T.Mesh(new T.PlaneGeometry(700, 700, 1, 1).rotateX(-Math.PI / 2), new T.ShaderMaterial({ uniforms: U, side: T.DoubleSide, transparent: true, depthWrite: false,
    vertexShader: 'varying vec3 vP; void main(){ vP=(modelMatrix*vec4(position,1.)).xyz; gl_Position=projectionMatrix*viewMatrix*vec4(vP,1.); }',
    fragmentShader: 'varying vec3 vP;' + WATER + `
      void main(){ vec3 V=vP-cameraPosition; float D=length(V); vec3 d=V/D; vec2 p=vP.xz; float f=1./(1.+D*.05);
        vec2 n=vec2(cos(p.x*1.7+uT*1.1+sin(p.y*.8))+.6*cos(p.x*4.1-uT*1.7+p.y*2.), cos(p.y*1.9+uT*.9+sin(p.x*.7))+.6*cos(p.y*4.7+uT*1.9-p.x*1.6))*.05*f; vec3 N=normalize(vec3(n.x,1.,n.y));
        if(cameraPosition.y>0.){ float fr=.04+.96*pow(1.-max(0.,dot(-d,N)),5.); vec3 r=reflect(d,N); vec3 sky=mix(vec3(.86,.91,.92),vec3(.50,.68,.82),smoothstep(0.,.6,r.y)); gl_FragColor=vec4(mix(vec3(.16,.30,.22),sky,fr),mix(.34,1.,smoothstep(0.,.45,fr))); }
        else { float c=max(0.,dot(d,N)); float win=smoothstep(.64,.70,c); vec3 tr=exp(-uC*D); vec3 up=mix(inscatter(vec3(0.,.1+n.x*3.,0.),0.), vec3(.93,1.,.95), win); gl_FragColor=vec4(up*tr*exp(-uK*0.)+inscatter(d,-cameraPosition.y)*(1.-tr), 1.); } }` })); surf.renderOrder = 1; scene.add(surf);
  // Himmel, Huegel und Wasser in der Ferne
  const sky = new T.Mesh(new T.SphereGeometry(300, 32, 20), new T.ShaderMaterial({ uniforms: U, side: T.BackSide, depthWrite: false, depthTest: false,
    vertexShader: 'varying vec3 vD; void main(){ vD=position; vec4 p=projectionMatrix*mat4(mat3(viewMatrix))*vec4(position,1.); gl_Position=p; }',
    fragmentShader: 'varying vec3 vD;' + WATER + `void main(){ vec3 d=normalize(vD); if(cameraPosition.y<0.){ gl_FragColor=vec4(inscatter(d,-cameraPosition.y),1.); return; }
      vec3 c=mix(vec3(.88,.92,.92),vec3(.45,.66,.84),smoothstep(0.,.55,d.y)); float a=atan(d.x,-d.z); float h1=.10+.035*sin(a*5.)+.02*sin(a*13.+1.)+.008*sin(a*37.), h2=.05+.018*sin(a*9.+2.)+.008*sin(a*31.);
      c=mix(vec3(.62,.72,.78),c,smoothstep(h1-.003,h1+.003,d.y)); c=mix(vec3(.30,.42,.33),c,smoothstep(h2-.002,h2+.002,d.y)); gl_FragColor=vec4(c,1.); }` })); sky.renderOrder = -10; sky.frustumCulled = false; scene.add(sky);
  // Schwebeteilchen: zeigen, wie schnell man wirklich ist
  const NP = 1500, pg = new T.BufferGeometry(), pp = new Float32Array(NP * 3); for (let i = 0; i < NP * 3; i++) pp[i] = rnd() * 9; pg.setAttribute('position', new T.BufferAttribute(pp, 3));
  const drift = new T.Vector3(), motes = new T.Points(pg, new T.ShaderMaterial({ uniforms: Object.assign({ uO: { value: drift }, uH: { value: 800 } }, U), transparent: true, depthWrite: false,
    vertexShader: 'uniform vec3 uO; uniform float uH; varying vec3 vP; varying float vA; void main(){ vec3 p=mod(position+uO-cameraPosition,9.)-4.5; vP=p+cameraPosition; vA=1.-smoothstep(3.,4.5,length(p)); vec4 m=viewMatrix*vec4(vP,1.); gl_Position=projectionMatrix*m; gl_PointSize=clamp(uH*.0065/max(.15,-m.z),1.,7.); }',
    fragmentShader: 'varying vec3 vP; varying float vA;' + WATER + 'void main(){ if(vP.y>-.03) discard; vec2 q=gl_PointCoord-.5; float a=smoothstep(.5,.1,length(q)); float lamp=0.; for(int i=0;i<2;i++){ vec3 L=uL[i]-vP; float d=length(L); lamp+=uLi*smoothstep(.45,.85,dot(-L/d,uLd))/(d*d+.4);} vec3 c=vec3(.95,1.,.85)*(exp(uK*vP.y)*.95+lamp*.8); gl_FragColor=vec4(c,a*vA*.5); }' })); motes.frustumCulled = false; motes.renderOrder = 2; scene.add(motes);
  const m4 = new T.Matrix4(), look = new T.Object3D(); let sa = 0;
  return { drift, motes, surf, step(dt, cur, rovPos) {
    drift.x += cur[0] * dt + .01 * dt; drift.y -= .006 * dt; drift.z += cur[2] * dt;
    sa += dt * .075; school.forEach((f, i) => { const a = sa + f.a * .55, R = 5.2 + f.r + Math.sin(sa * 3 + f.w) * .25, x = 1 + Math.cos(a) * R, z = -17 + Math.sin(a) * R * .8; let y = -3.4 + f.h + Math.sin(sa * 5 + f.w) * .15; y = Math.max(y, ground(x, z) + .3);
      let dx = x - rovPos[0], dy = y - rovPos[1], dz = z - rovPos[2], d = Math.hypot(dx, dy, dz) || 1, k = Math.max(0, 1 - d / 1.4) * .9; look.position.set(x + dx / d * k, Math.min(-.2, y + dy / d * k), z + dz / d * k); const b = a + .12; look.lookAt(1 + Math.cos(b - .24) * R * 1, look.position.y, -17 + Math.sin(b - .24) * R * .8); look.scale.setScalar(f.s); look.updateMatrix(); egli.setMatrixAt(i, look.matrix); }); egli.instanceMatrix.needsUpdate = true;
    fel.forEach((f, i) => { const a = sa * .55 + f.a, R = 4.6 + f.r, cx = BOAT[0] + 3, cz = BOAT[1] - 4.5, x = cx + Math.cos(a) * R, z = cz + Math.sin(a) * R, y = ground(x, z) + f.h + Math.sin(sa * 4 + f.w) * .08, dx = x - rovPos[0], dy = y - rovPos[1], dz = z - rovPos[2], d = Math.hypot(dx, dy, dz) || 1, k = Math.max(0, 1 - d / 1.6) * 1.1;
      look.position.set(x + dx / d * k, Math.max(ground(x, z) + .12, y + dy / d * k), z + dz / d * k); look.lookAt(look.position.x + Math.sin(a), look.position.y, look.position.z - Math.cos(a)); look.scale.setScalar(f.s); look.updateMatrix(); felchen.setMatrixAt(i, look.matrix); }); felchen.instanceMatrix.needsUpdate = true;
    const wt = U.uT.value; skiff.position.y = .012 * Math.sin(wt * 1.1); skiff.rotation.set(.007 * Math.sin(wt * .9), 0, .012 * Math.sin(wt * 1.3 + 1));
    const ha = Math.sin(sa * .8) * .5; hecht.position.set(bx - 1.9 + ha, ground(bx - 1.9 + ha, bz + 1.6) + .55, bz + 1.6); hecht.rotation.y = 2.2 + ha * .4;
  } };
}

/* ---------- Kabel ---------- */
function buildCable(scene) {
  const SEG = 96, R = 6, pos = new Float32Array((SEG + 1) * R * 3), nor = new Float32Array((SEG + 1) * R * 3), idx = [];
  for (let i = 0; i < SEG; i++) for (let j = 0; j < R; j++) { const a = i * R + j, b = i * R + (j + 1) % R; idx.push(a, a + R, b, b, a + R, b + R); }
  const g = new T.BufferGeometry(); g.setAttribute('position', new T.BufferAttribute(pos, 3)); g.setAttribute('normal', new T.BufferAttribute(nor, 3)); g.setIndex(idx);
  const m = new T.Mesh(g, lam({ color: 0x3f8fe0 })); m.frustumCulled = false; scene.add(m);
  const fl = Array.from({ length: 6 }, () => { const f = new T.Mesh(new T.CylinderGeometry(.018, .018, .055, 14), lam({ color: 0xff7a2f })); scene.add(f); return f; });
  const up = new T.Vector3(0, 1, 0), n = new T.Vector3(), b = new T.Vector3(), t = new T.Vector3(), q = new T.Vector3();
  return { m, fl, update(cable, end, out, floats) {
    m.visible = !!cable; fl.forEach((f) => { f.visible = !!cable && floats; }); if (!cable) return;
    const pts = cable.map((c) => new T.Vector3(...c.x)); pts[pts.length - 1].set(...end); const cv = new T.CatmullRomCurve3(pts, false, 'centripetal');
    for (let i = 0; i <= SEG; i++) { const s = 1 - Math.pow(1 - i / SEG, 1.6); cv.getPoint(s, q); cv.getTangent(s, t); n.crossVectors(t, Math.abs(t.y) > .9 ? new T.Vector3(1, 0, 0) : up).normalize(); b.crossVectors(t, n);
      for (let j = 0; j < R; j++) { const a = j / R * 6.283, c = Math.cos(a), d = Math.sin(a), k = (i * R + j) * 3; for (let e = 0; e < 3; e++) { const v = n.getComponent(e) * c + b.getComponent(e) * d; nor[k + e] = v; pos[k + e] = q.getComponent(e) + v * .0045; } } }
    g.attributes.position.needsUpdate = g.attributes.normal.needsUpdate = true;
    fl.forEach((f, i) => { const s = Math.max(0, 1 - (.4 + i * .5) / out); cv.getPoint(s, f.position); cv.getTangent(s, t); f.quaternion.setFromUnitVectors(up, t.normalize()); });
  } };
}
window.ROVWorld = { BOAT, ground, U, buildRov, buildLake, buildCable, lam, wet };
})();
