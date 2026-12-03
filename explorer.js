// Multi-method map explorer. Maps are always drawn in their thermal-image gray; method colours mark only trajectories and
// cameras. Layouts, all in one WebGL canvas with one shared camera:
//   overlay (One view, default): every ticked trajectory together over one method's map (chosen in the legend or the Map
//                                select) or no map
//   wipe    (Compare two maps): the left map left of a draggable divider, the right map right of it, both trajectories
//                               on both sides
//   grid    (Side by side):      one viewport per method with its own map and trajectory
// Data: data/manifest.json + data/<seq>/<method>.<sim3|se3>.bin (see build_map_explorer.py for the layout). Estimate data
// are in the GT frame, one file per alignment (sim3, se3; sim3s, se3s fitted on the start): the alignment moved the camera poses and the metric depths were placed with
// them, so a monocular method's scale never scales its map. The root rotates the camera-style GT frame (x right, y down,
// z forward) to three.js axes (y up).
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Line2 } from 'three/addons/lines/Line2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineGeometry } from 'three/addons/lines/LineGeometry.js';

const GT_COLOR = '#ffe27a';
const HALO = '#0b1220';
const BG = new THREE.Color('#0b1220');
const CACHE_LIMIT = 12;
const $ = (id) => document.getElementById(id);

const stage = $('mx-stage'), canvas = $('mx-canvas'), status = $('mx-status'), panesEl = $('mx-panes');
const seqSel = $('mx-seq'), mapSel = $('mx-map'), leftSel = $('mx-left'), rightSel = $('mx-right');
const methodsEl = $('mx-methods'), legendEl = $('mx-legend'), divEl = $('mx-div');
const sizeIn = $('mx-size'), brightIn = $('mx-bright'), cbTraj = $('mx-traj'), cbGt = $('mx-gt'), cbCams = $('mx-cams');

let manifest = null, seq = null, mode = 'overlay';
let alignKind = 'sim3', fitOn = 'whole', align = 'sim3';   // align: file suffix, sim3 / se3 (+ 's': fitted on the start)
let chosen = new Set();              // ticked method ids (kept across sequences)
let oneMap = null;                   // map in one view: a method id or 'none'
let leftMap = null, rightMap = null; // maps in the two-map comparison
let divFrac = 0.5;                   // divider position in the comparison, fraction of the stage width
let hoverId = null;                  // method pointed at in the legend: drawn as usual, the others dim
let legendKey = '';                  // sequence + ticked methods the legend was built for
const cache = new Map();             // "seq/method/align" -> entry
const lineMats = [];

// sRGB 8-bit gray -> linear 16-bit (three.js treats vertex colours as linear; 16 bits keep all 256 gray levels distinct,
// 8 bits would merge the dark ones)
const LIN = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  const x = i / 255;
  LIN[i] = Math.round(65535 * (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
}

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
const scene = new THREE.Scene();
scene.background = BG.clone();
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1e6);
const controls = new OrbitControls(camera, canvas);
controls.screenSpacePanning = true;
const root = new THREE.Group();
root.matrixAutoUpdate = false;
root.matrix.set(1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1);   // rdf -> y up (a rotation)
scene.add(root);
let gtObj = null, gtAttr = null;

const meta = (id) => manifest.methods.find((m) => m.id === id);
const keyOf = (id) => seq.id + '/' + id + '/' + align;   // each alignment is its own file

// Trajectory lines are an overlay: drawn after the maps (renderOrder) without depth test, so map points never hide them.
function fatLine(xyz, color, width, order) {
  const g = new LineGeometry();
  g.setPositions(xyz);
  const mat = new LineMaterial({ color: new THREE.Color(color), linewidth: width, worldUnits: false,  // a Color, not a string
                                 depthTest: false, depthWrite: false });
  lineMats.push(mat);
  const l = new Line2(g, mat);
  l.computeLineDistances();
  l.frustumCulled = false;
  l.renderOrder = order;
  return l;
}

let pending = false;
function requestRender() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; render(); });
}

// methods of the current sequence that are ticked and have data, in manifest order
function shown() { return manifest.methods.map((m) => m.id).filter((id) => chosen.has(id) && seq.arms[id]); }

// keep the chosen maps among the ticked methods
function fixMaps() {
  const ids = shown();
  if (oneMap !== 'none' && !ids.includes(oneMap)) oneMap = ids[0] || 'none';
  if (!ids.includes(leftMap)) leftMap = ids[0] || null;
  if (!ids.includes(rightMap)) rightMap = ids.find((x) => x !== leftMap) || leftMap;
}

// Panes in CSS pixels from the stage's top left: viewport x, y, w, h; scissor sx, sw (same y and height); ids: the
// trajectories drawn; map: the method whose map is drawn (or null); kind: one / wipe / grid.
function layout() {
  const W = stage.clientWidth, H = stage.clientHeight, ids = shown();
  if (mode === 'wipe' && ids.length) {
    const d = Math.round(W * divFrac), tr = [...new Set([leftMap, rightMap])];
    return [{ ids: tr, x: 0, y: 0, w: W, h: H, sx: 0, sw: d, map: leftMap, kind: 'wipe' },
            { ids: tr, x: 0, y: 0, w: W, h: H, sx: d, sw: W - d, map: rightMap, kind: 'wipe' }];
  }
  if (mode === 'grid' && ids.length > 1) {
    const n = ids.length, cols = n <= 2 ? n : n <= 4 ? 2 : n <= 6 ? 3 : 4, rows = Math.ceil(n / cols);
    const w = Math.floor(W / cols), h = Math.floor(H / rows);
    return ids.map((id, i) => ({ ids: [id], x: (i % cols) * w, y: Math.floor(i / cols) * h, w, h,
                                 sx: (i % cols) * w, sw: w, map: id, kind: 'grid' }));
  }
  if (mode === 'grid') return [{ ids, x: 0, y: 0, w: W, h: H, sx: 0, sw: W, map: ids[0] || null, kind: 'grid' }];
  return [{ ids, x: 0, y: 0, w: W, h: H, sx: 0, sw: W, map: oneMap === 'none' ? null : oneMap, kind: 'one' }];
}

function stageHeight() {
  const n = shown().length;
  if (mode !== 'grid' || n <= 2) return 620;
  const cols = n <= 4 ? 2 : n <= 6 ? 3 : 4;
  return Math.ceil(n / cols) >= 2 ? 760 : 620;
}

function resize() {
  if (!manifest || !seq) return;
  stage.style.height = (window.innerWidth <= 700 ? Math.round(stageHeight() * 0.7) : stageHeight()) + 'px';
  renderer.setSize(stage.clientWidth, stage.clientHeight, false);
  const p = layout()[0];
  camera.aspect = Math.max(p.w, 1) / Math.max(p.h, 1);
  camera.updateProjectionMatrix();
  paneLabels();
  requestRender();
}

function render() {
  if (!seq) return;
  const H = stage.clientHeight, pr = renderer.getPixelRatio(), panes = layout();
  if (gtObj) gtObj.visible = cbGt.checked;
  renderer.setScissorTest(true);
  for (const p of panes) {
    for (const [, e] of cache) e.group.visible = false;
    for (const id of p.ids) {
      const e = cache.get(keyOf(id));
      if (!e) continue;
      const dim = p.kind !== 'grid' && hoverId !== null && hoverId !== id && p.ids.includes(hoverId);
      const top = p.kind !== 'grid' && hoverId === id;
      e.group.visible = true;
      e.points.visible = p.map === id;
      e.traj.visible = cbTraj.checked;
      e.halo.visible = cbTraj.checked && !dim;
      e.cams.visible = cbCams.checked && !dim;
      e.traj.material.color.copy(e.color);
      if (dim) e.traj.material.color.lerp(BG, 0.75);
      e.halo.renderOrder = top ? 13 : 9;             // the pointed-at trajectory above the others (GT stays on top)
      e.traj.renderOrder = top ? 14 : 10;
    }
    camera.aspect = Math.max(p.w, 1) / Math.max(p.h, 1);
    camera.updateProjectionMatrix();
    lineMats.forEach((m) => m.resolution.set(p.w * pr, p.h * pr));
    renderer.setViewport(p.x, H - p.y - p.h, p.w, p.h);
    renderer.setScissor(p.sx, H - p.y - p.h, p.sw, p.h);
    renderer.render(scene, camera);
  }
  renderer.setScissorTest(false);
}

const inflight = new Map();          // key -> Promise of the entry, so one key is never built twice

function loadArm(seqEntry, methodId, al) {
  const key = seqEntry.id + '/' + methodId + '/' + al;
  if (cache.has(key)) { const e = cache.get(key); cache.delete(key); cache.set(key, e); return Promise.resolve(e); }
  if (!inflight.has(key)) {
    inflight.set(key, buildArm(seqEntry, methodId, al, key).finally(() => inflight.delete(key)));
  }
  return inflight.get(key);
}

async function buildArm(seqEntry, methodId, al, key) {
  const info = seqEntry.arms[methodId][al];
  const m = meta(methodId);
  const resp = await fetch(info.file);
  if (!resp.ok) throw new Error(info.file + ': HTTP ' + resp.status);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength !== info.bytes) throw new Error(info.file + ': unexpected size');
  const n = info.n, [lo, hi] = info.bbox, o = info.offsets;
  const q = new Uint16Array(buf, o.xyz, n * 3), gray = new Uint8Array(buf, o.gray, n);
  const pos = new Float32Array(n * 3), col = new Uint16Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) pos[3 * i + k] = lo[k] + (q[3 * i + k] / 65535) * (hi[k] - lo[k]);
    const c = LIN[gray[i]];
    col[3 * i] = c; col[3 * i + 1] = c; col[3 * i + 2] = c;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
  geo.computeBoundingBox();
  // material colour multiplies the vertex gray: the map brightness slider (the gray levels keep their order)
  const pmat = new THREE.PointsMaterial({ size: +sizeIn.value, sizeAttenuation: false, vertexColors: true });
  pmat.color.setScalar(+brightIn.value);
  const points = new THREE.Points(geo, pmat);
  points.frustumCulled = false;
  const trajXYZ = new Float32Array(buf, o.traj, info.n_traj * 3);
  const xyz = Array.from(trajXYZ);
  const halo = fatLine(xyz, HALO, 6, 9);               // dark outline: the line stays visible over bright map points
  const traj = fatLine(xyz, m.color, 3, 10);
  const cg = new THREE.BufferGeometry();
  cg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(buf, o.cams, info.n_cam_vertices * 3), 3));
  const cams = new THREE.LineSegments(cg, new THREE.LineBasicMaterial({ color: new THREE.Color(m.color),
                                                                     depthTest: false, depthWrite: false }));
  cams.frustumCulled = false;
  cams.renderOrder = 5;                                // over the map, under the trajectory lines
  const group = new THREE.Group();
  group.add(points, halo, traj, cams);
  group.visible = false;
  root.add(group);
  const e = { group, points, halo, traj, cams, pmat, color: new THREE.Color(m.color),
              trajAttr: new THREE.BufferAttribute(trajXYZ, 3) };
  cache.set(key, e);
  evict();
  return e;
}

function dropLineMat(m) {
  const i = lineMats.indexOf(m);
  if (i >= 0) lineMats.splice(i, 1);
}

// least recently used first; the maps on screen are never evicted
function evict() {
  const inUse = new Set(shown().map(keyOf));
  for (const [k, e] of [...cache]) {
    if (cache.size <= CACHE_LIMIT) break;
    if (inUse.has(k)) continue;
    cache.delete(k);
    root.remove(e.group);
    e.group.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
    dropLineMat(e.traj.material); dropLineMat(e.halo.material);
  }
}

function setGt() {
  if (gtObj) {
    root.remove(gtObj);
    gtObj.traverse((c) => { if (c.geometry) c.geometry.dispose(); if (c.material) c.material.dispose(); });
    gtObj.children.forEach((c) => dropLineMat(c.material));
  }
  const xyz = seq.gt.flat();
  gtAttr = new THREE.BufferAttribute(new Float32Array(xyz), 3);
  gtObj = new THREE.Group();
  const halo = fatLine(xyz, HALO, 6, 20);            // dark outline under the dashes (order 20, then 21)
  const line = fatLine(xyz, GT_COLOR, 3, 21);
  line.material.dashed = true; line.material.dashSize = 6; line.material.gapSize = 3;
  line.material.needsUpdate = true;
  gtObj.add(halo, line);
  root.add(gtObj);
}

function partialNote(info) {
  return info.kind === 'segment'
    ? 'partial output: longest continuous part, ' + Math.round(100 * (info.segment_fraction || 0)) + ' % of the frames' : '';
}

// with Fitted on: Start, the part of this method's trajectory the alignment was fitted on
function startNote(id) {
  const sf = fitOn === 'start' && seq.arms[id] && seq.arms[id].start_fit;
  if (!sf) return '';
  if (sf.whole) return 'fitted on the whole trajectory (' + (sf.reason ? 'degenerate start' : 'no start with a turn') + ')';
  const part = seq.arms[id].kind === 'segment' ? ' of its continuous part' : '';
  return 'fitted on its first ' + Math.round(sf.gt_path) + ' m (' + Math.round(100 * sf.n_fit / seq.arms[id].n_fit)
    + ' % of the frames' + part + ')';
}

function methodList() {
  methodsEl.replaceChildren();
  for (const m of manifest.methods) {
    const info = seq.arms[m.id];
    const lab = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = chosen.has(m.id) && !!info; cb.disabled = !info;
    cb.onchange = () => { if (cb.checked) chosen.add(m.id); else chosen.delete(m.id); changed(false); };
    const sw = document.createElement('span'); sw.className = 'mx-sw'; sw.style.background = m.color;
    lab.append(cb, sw, document.createTextNode(m.label));
    const note = !info ? 'no output' : partialNote(info);
    if (note) { const s = document.createElement('span'); s.className = 'mx-note'; s.textContent = '(' + note + ')'; lab.append(s); }
    if (!info) { lab.classList.add('mx-off'); lab.title = 'No usable trajectory output for this sequence'; }
    methodsEl.append(lab);
  }
  const act = document.createElement('span'); act.className = 'mx-actions';
  for (const [t, f] of [['All', () => manifest.methods.forEach((m) => chosen.add(m.id))], ['None', () => chosen.clear()]]) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = t;
    b.onclick = () => { f(); methodList(); changed(false); };
    act.append(b);
  }
  methodsEl.append(act);
}

function fillSelect(sel, ids, value, none) {
  sel.replaceChildren();
  for (const id of ids) sel.add(new Option(meta(id).label, id));
  if (none) sel.add(new Option('None (trajectories only)', 'none'));
  if (value !== null) sel.value = value;
}

// selects of the current layout; the others are hidden
function mapList() {
  fixMaps();
  const ids = shown();
  fillSelect(mapSel, ids, oneMap, true);
  fillSelect(leftSel, ids, leftMap, false);
  fillSelect(rightSel, ids, rightMap, false);
  $('mx-mapfield').hidden = mode !== 'overlay';
  $('mx-leftfield').hidden = mode !== 'wipe';
  $('mx-rightfield').hidden = mode !== 'wipe';
  divEl.hidden = mode !== 'wipe' || !ids.length;
}

function label(text, color, sub, cls, box) {
  const lab = document.createElement('div'); lab.className = 'mx-label ' + cls;
  const nm = document.createElement('span'); nm.className = 'mx-name'; nm.textContent = text;
  if (color) nm.style.color = color;
  lab.append(nm);
  for (const t of sub) {
    if (!t) continue;
    const s = document.createElement('span'); s.className = 'mx-sub'; s.textContent = t; s.style.display = 'block'; lab.append(s);
  }
  (box || panesEl).append(lab);
}

function paneLabels() {
  panesEl.replaceChildren();
  const alignTxt = (alignKind === 'sim3' ? 'Sim(3)' : 'SE(3)') + ' aligned to ground truth'
    + (fitOn === 'start' ? ' on the start of the trajectory' : '');
  const panes = layout();
  if (!shown().length) label('No method ticked', null, [alignTxt], 'mx-tl');
  else if (panes[0].kind === 'wipe') {
    label('Map: ' + meta(leftMap).label, meta(leftMap).color,
          [partialNote(seq.arms[leftMap]), alignTxt, startNote(leftMap)], 'mx-tl');
    label('Map: ' + meta(rightMap).label, meta(rightMap).color,
          [partialNote(seq.arms[rightMap]), alignTxt, startNote(rightMap)], 'mx-tr');
    divEl.style.left = Math.round(stage.clientWidth * divFrac) + 'px';
    divEl.setAttribute('aria-valuenow', String(Math.round(100 * divFrac)));
  } else if (panes[0].kind === 'one') {
    const id = panes[0].map;
    label(id ? 'Map: ' + meta(id).label : 'Trajectories only (no map)', id ? meta(id).color : null,
          [id ? partialNote(seq.arms[id]) : '', alignTxt, id ? startNote(id) : ''], 'mx-tl');
  } else {
    for (const p of panes) {
      const d = document.createElement('div'); d.className = 'mx-pane';
      Object.assign(d.style, { left: p.x + 'px', top: p.y + 'px', width: p.w + 'px', height: p.h + 'px' });
      label(meta(p.map).label, meta(p.map).color, [partialNote(seq.arms[p.map]), alignTxt, startNote(p.map)], '', d);
      panesEl.append(d);
    }
  }
  syncLegend();
}

// The ticked methods. One view: click shows that method's map; comparison: click sets the right map (the left one is
// set in its select); side by side: every panel already has its map, the buttons only label. Pointing at a method dims
// the others. Rebuilt only when the sequence or the ticked methods change (buttons keep focus across other updates).
function legend() {
  const key = seq.id + '|' + shown().join(',');
  if (key === legendKey) return;
  legendKey = key;
  legendEl.replaceChildren();
  hoverId = null;
  for (const id of shown()) {
    const m = meta(id);
    const b = document.createElement('button'); b.type = 'button'; b.dataset.id = id;
    const i = document.createElement('i'); i.style.borderTopColor = m.color;
    const tag = document.createElement('span'); tag.className = 'mx-tag';
    b.append(i, document.createTextNode(m.label), tag);
    b.onclick = () => {
      if (mode === 'overlay') oneMap = id;
      else if (mode === 'wipe') rightMap = id;
      else return;
      mapList(); paneLabels(); requestRender();
    };
    const enter = () => { hoverId = id; requestRender(); };
    const leave = () => { if (hoverId === id) { hoverId = null; requestRender(); } };
    b.onmouseenter = enter; b.onfocus = enter; b.onmouseleave = leave; b.onblur = leave;
    legendEl.append(b);
  }
  const s = document.createElement('span'); s.className = 'mx-gt';
  const i = document.createElement('i'); i.style.borderTopColor = GT_COLOR;
  s.append(i, document.createTextNode('Ground truth')); legendEl.append(s);
}

function syncLegend() {
  for (const b of legendEl.querySelectorAll('button[data-id]')) {
    const id = b.dataset.id;
    let tag = '', on = false;
    if (mode === 'overlay') { on = id === oneMap; tag = on ? 'map' : ''; b.title = 'Show the map of ' + meta(id).label; }
    else if (mode === 'wipe') {
      on = id === leftMap || id === rightMap;
      tag = id === leftMap && id === rightMap ? 'left + right map' : id === leftMap ? 'left map' : id === rightMap ? 'right map' : '';
      b.title = 'Show the map of ' + meta(id).label + ' on the right';
    } else b.title = meta(id).label;
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-disabled', String(mode === 'grid'));
    b.querySelector('.mx-tag').textContent = tag ? ' (' + tag + ')' : '';
  }
}

// [attribute, world matrix] of what the view is fitted to: the GT when shown (every estimate is aligned to it, so a method
// that drifts far away does not shrink all panels), otherwise the trajectories on screen
function framePoints() {
  const out = [];
  scene.updateMatrixWorld(true);
  if (gtAttr && cbGt.checked) return [[gtAttr, root.matrixWorld]];
  for (const id of shown()) {
    const e = cache.get(keyOf(id));
    if (!e) continue;
    out.push([e.trajAttr, e.group.matrixWorld]);
  }
  if (gtAttr && !out.length) out.push([gtAttr, root.matrixWorld]);
  return out;
}

function frame(view) {
  const pts = framePoints();
  if (!pts.length) return;
  const box = new THREE.Box3();
  for (const [attr, m] of pts) box.union(new THREE.Box3().setFromBufferAttribute(attr).applyMatrix4(m));
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1);
  camera.near = r / 1000; camera.far = r * 50;
  const p = layout()[0];
  camera.aspect = Math.max(p.w, 1) / Math.max(p.h, 1);
  camera.updateProjectionMatrix();
  let dir;
  if (view === 'top') dir = new THREE.Vector3(0, 1, 0.001);
  else if (view === 'fit') dir = camera.position.clone().sub(controls.target);
  else dir = new THREE.Vector3(0, 0.9, 1);
  if (dir.lengthSq() === 0) dir.set(0, 0.9, 1);
  dir.normalize();
  const tv = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)), th = tv * camera.aspect;
  const probe = camera.clone();
  probe.position.copy(c).add(dir); probe.up.copy(camera.up); probe.lookAt(c); probe.updateMatrixWorld(true);
  const right = new THREE.Vector3().setFromMatrixColumn(probe.matrixWorld, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(probe.matrixWorld, 1);
  // the trajectories (and the GT when shown) stand for the scene: smallest distance with all of them in view, 10 % margin
  let dist = 0;
  const o = new THREE.Vector3();
  for (const [attr, m] of pts) {
    for (let i = 0; i < attr.count; i++) {
      o.fromBufferAttribute(attr, i).applyMatrix4(m).sub(c);
      dist = Math.max(dist, o.dot(dir) + Math.max(Math.abs(o.dot(right)) / th, Math.abs(o.dot(up)) / tv));
    }
  }
  dist = Math.max(dist * 1.1, r * 0.01);
  camera.position.copy(c).add(dir.clone().multiplyScalar(dist));
  controls.target.copy(c);
  controls.update();
  requestRender();
}

// Initial state from the URL hash, e.g.
// #seq=2021-08-06-11-23-45&methods=slam_m3,dpvslam&mode=wipe&left=slam_m3&right=dpvslam&div=0.5&align=se3&fit=start&view=top
//  mode: overlay (one view, default) / wipe (compare two maps) / grid (side by side); map: method id or none (one view);
//  also bright (0.3-1), cams=1, traj=0, gt=0
const HASH = new URLSearchParams(location.hash.slice(1));
let initialView = HASH.get('view') === 'top' ? 'top' : 'reset';

let generation = 0;                  // only the latest request updates the status and the framing
let needFrame = false;               // a framing asked for by any request, done when the latest one completes
async function changed(first) {
  const gen = ++generation;
  if (first) needFrame = true;
  mapList();
  legend();
  resize();
  status.textContent = 'Loading…'; status.style.display = '';
  // wait for every load (a failed one must not leave the others undrawn)
  const res = await Promise.allSettled(shown().map((id) => loadArm(seq, id, align)));
  const bad = res.find((r) => r.status === 'rejected');
  const err = bad ? bad.reason : null;
  if (gen !== generation) return;
  if (err) status.textContent = 'Could not load the maps: ' + err.message;
  else if (!shown().length) status.textContent = 'Tick at least one method.';
  else status.style.display = 'none';
  evict();
  resize();
  if (needFrame && shown().length) { needFrame = false; frame(initialView); initialView = 'reset'; }
  requestRender();
}

function setMode(m) {
  mode = m;
  document.querySelectorAll('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.mode === m)));
}

function setDiv(f) {
  divFrac = Math.min(0.98, Math.max(0.02, f));
  paneLabels(); requestRender();
}

function initUi() {
  for (const s of manifest.sequences) seqSel.add(new Option(s.label, s.id));
  seqSel.onchange = () => {
    seq = manifest.sequences.find((s) => s.id === seqSel.value);
    setGt(); methodList(); changed(true);
  };
  mapSel.onchange = () => { oneMap = mapSel.value; paneLabels(); requestRender(); };
  leftSel.onchange = () => { leftMap = leftSel.value; paneLabels(); requestRender(); };
  rightSel.onchange = () => { rightMap = rightSel.value; paneLabels(); requestRender(); };
  document.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => { setMode(b.dataset.mode); changed(false); }; });
  const setAlign = () => {
    align = alignKind + (fitOn === 'start' ? 's' : '');
    document.querySelectorAll('[data-align]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.align === alignKind)));
    document.querySelectorAll('[data-fit]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.fit === fitOn)));
    if (manifest && seq) changed(false);
  };
  document.querySelectorAll('[data-align]').forEach((b) => { b.onclick = () => { alignKind = b.dataset.align; setAlign(); }; });
  document.querySelectorAll('[data-fit]').forEach((b) => { b.onclick = () => { fitOn = b.dataset.fit; setAlign(); }; });
  // start-fitted files exist only when the builder ran with --start-len
  if (manifest.start_fit) {
    $('mx-fitfield').hidden = false;
    $('mx-fitstart').title = 'Fitted on the shortest start of the trajectory with at least ' + manifest.start_fit.min_gt_path
      + ' m of ground-truth path that includes a turn (spread of at least ' + manifest.start_fit.min_spread + ' m)';
  }
  $('mx-reset').onclick = () => frame('reset');
  $('mx-top').onclick = () => frame('top');
  $('mx-fit').onclick = () => frame('fit');
  sizeIn.oninput = () => { for (const [, e] of cache) e.pmat.size = +sizeIn.value; requestRender(); };
  brightIn.oninput = () => { for (const [, e] of cache) e.pmat.color.setScalar(+brightIn.value); requestRender(); };
  for (const cb of [cbTraj, cbGt, cbCams]) cb.onchange = requestRender;
  // divider: drag, or arrow keys / Home / End when focused
  const fromX = (x) => { const r = stage.getBoundingClientRect(); return (x - r.left) / Math.max(r.width, 1); };
  divEl.onpointerdown = (ev) => { divEl.setPointerCapture(ev.pointerId); ev.preventDefault(); };
  divEl.onpointermove = (ev) => { if (divEl.hasPointerCapture(ev.pointerId)) setDiv(fromX(ev.clientX)); };
  divEl.onkeydown = (ev) => {
    const k = { ArrowLeft: -0.02, ArrowRight: 0.02, ArrowDown: -0.02, ArrowUp: 0.02 }[ev.key];
    if (k) setDiv(divFrac + k); else if (ev.key === 'Home') setDiv(0); else if (ev.key === 'End') setDiv(1); else return;
    ev.preventDefault();
  };
  controls.addEventListener('change', requestRender);
  new ResizeObserver(resize).observe(stage);
  window.addEventListener('resize', resize);
}

async function boot() {
  try {
    const r = await fetch('data/manifest.json');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    manifest = await r.json();
  } catch (err) {
    status.textContent = 'Could not load data/manifest.json: ' + err.message;
    return;
  }
  if (manifest.title) $('mx-title').textContent = manifest.title;
  initUi();
  const ids = manifest.methods.map((m) => m.id);
  const hm = (HASH.get('methods') || '').split(',').filter((x) => ids.includes(x));
  chosen = new Set(hm.length ? hm : (manifest.default_methods || ids.slice(0, 4)).filter((x) => ids.includes(x)));
  const hs = HASH.get('seq');
  if (hs && manifest.sequences.some((s) => s.id === hs)) seqSel.value = hs;
  const hmode = HASH.get('mode');
  setMode(hmode === 'grid' || hmode === 'wipe' ? hmode : 'overlay');
  oneMap = HASH.get('map'); leftMap = HASH.get('left'); rightMap = HASH.get('right');   // checked by fixMaps
  const dv = parseFloat(HASH.get('div'));
  if (Number.isFinite(dv)) divFrac = Math.min(0.98, Math.max(0.02, dv));
  const br = parseFloat(HASH.get('bright'));
  if (Number.isFinite(br)) brightIn.value = String(Math.min(1, Math.max(0.3, br)));
  if (HASH.get('fit') === 'start' && manifest.start_fit) { fitOn = 'start'; document.querySelector('[data-fit="start"]').click(); }
  if (HASH.get('align') === 'se3') document.querySelector('[data-align="se3"]').click();
  if (HASH.get('cams') === '1') cbCams.checked = true;
  if (HASH.get('traj') === '0') cbTraj.checked = false;
  if (HASH.get('gt') === '0') cbGt.checked = false;
  seq = manifest.sequences.find((s) => s.id === seqSel.value);
  setGt();
  methodList();
  await changed(true);
}

boot();
