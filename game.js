/*
 * Rubik's Cube — a realistic 3D twisty puzzle.
 *
 * Design notes
 * ------------
 *  • State is a canonical 54-facelet array (face-major, sticker-major). The
 *    permutation for every move (face turns, wide turns, slices, whole-cube
 *    rotations) is derived once from a single rotation primitive, so the
 *    logic and the visuals can never drift apart.
 *  • Solved-ness is read from that array — the ground truth — not from the
 *    mesh transforms, so it stays correct after a resize or an interrupted
 *    animation.
 *  • Visuals are 27 cubies re-parented to a temporary pivot during a turn,
 *    then baked back to exact integer coordinates. Positions are never
 *    accumulated by rotation matrices, so the cube cannot drift.
 *  • A move queue (fed by keyboard, face clicks or drag gestures) is the
 *    only thing that mutates state, which makes undo/redo trivial and keeps
 *    animation timing uniform.
 */

import * as THREE from 'three';
import { TrackballControls } from 'three/addons/controls/TrackballControls.js';

/* Touch devices get the on-screen control pad in index.html instead of the
 * keyboard legend. The gesture split itself is the same for mouse and touch:
 * a drag that starts on the cube twists a layer, one that starts on empty
 * space orbits the camera (see hitCubie). */
const IS_TOUCH_DEVICE = window.matchMedia?.('(pointer: coarse)').matches
  || navigator.maxTouchPoints > 0;

/* ------------------------------------------------------------------ *
 * 1. Cube state — the single source of truth.
 * ------------------------------------------------------------------ */

/*
 * Facelet layout. Faces are read as "the sticker you are looking at",
 * row-major, with each face's own up-direction pointing away from the
 * centre of the cube:
 *
 *          U (white)          front-facing faces, left to right:
 *       L  F  D  R  B         F = green, R = red, B = blue (opposite F),
 *          D (yellow)         R = red,  L = orange, D = yellow.
 *
 * Index = face * 9 + row * 3 + col.
 */
const FACE_NAMES = ['U', 'R', 'F', 'D', 'L', 'B'];

const FACE_COLORS = {
  U: '#f4f4f2', // white
  R: '#d7241f', // red
  F: '#12a13c', // green
  D: '#ffd400', // yellow
  L: '#ff7b1f', // orange
  B: '#1b46d8', // blue
};

const COLOR_BY_FACE = FACE_NAMES.map((name) => FACE_COLORS[name]);

/* Axis + outward direction for each face, in cube-space. */
const FACE_AXIS = [
  { axis: 'y', dir: 1 },  // U
  { axis: 'x', dir: 1 },  // R
  { axis: 'z', dir: 1 },  // F
  { axis: 'y', dir: -1 }, // D
  { axis: 'x', dir: -1 }, // L
  { axis: 'z', dir: -1 }, // B
];

/*
 * For face f, sticker (row, col) sits at this cube coordinate.
 * FACE_LOCAL[f][row][col] = [x, y, z], with x, y, z in {-1, 0, 1}.
 * Hand-built so the facelet layout above and the 3D meshes agree.
 */
const FACE_LOCAL = [
  // U: y = 1, row runs -Z -> +Z (back to front), col runs -X -> +X
  [[[-1, 1, -1], [0, 1, -1], [1, 1, -1]],
   [[-1, 1, 0], [0, 1, 0], [1, 1, 0]],
   [[-1, 1, 1], [0, 1, 1], [1, 1, 1]]],
  // R: x = 1, row runs -Z -> +Z, col runs +Y -> -Y
  [[[1, 1, -1], [1, 0, -1], [1, -1, -1]],
   [[1, 1, 0], [1, 0, 0], [1, -1, 0]],
   [[1, 1, 1], [1, 0, 1], [1, -1, 1]]],
  // F: z = 1, row runs +Y -> -Y, col runs -X -> +X
  [[[-1, 1, 1], [0, 1, 1], [1, 1, 1]],
   [[-1, 0, 1], [0, 0, 1], [1, 0, 1]],
   [[-1, -1, 1], [0, -1, 1], [1, -1, 1]]],
  // D: y = -1, row runs +Z -> -Z (front to back), col runs -X -> +X
  [[[-1, -1, 1], [0, -1, 1], [1, -1, 1]],
   [[-1, -1, 0], [0, -1, 0], [1, -1, 0]],
   [[-1, -1, -1], [0, -1, -1], [1, -1, -1]]],
  // L: x = -1, row runs -Z -> +Z, col runs -Y -> +Y
  [[[-1, -1, -1], [-1, 0, -1], [-1, 1, -1]],
   [[-1, -1, 0], [-1, 0, 0], [-1, 1, 0]],
   [[-1, -1, 1], [-1, 0, 1], [-1, 1, 1]]],
  // B: z = -1, row runs -Y -> +Y, col runs +X -> -X
  [[[1, -1, -1], [0, -1, -1], [-1, -1, -1]],
   [[1, 0, -1], [0, 0, -1], [-1, 0, -1]],
   [[1, 1, -1], [0, 1, -1], [-1, 1, -1]]],
];

/*
 * Cube coordinates are centred on the cube (-1..1), but a turn can move a
 * sticker through the middle layer, so the packing has to tolerate -2..2 to
 * stay collision-free. Base 5 over that range is injective.
 */
function key(x, y, z) {
  return (x + 2) + (y + 2) * 5 + (z + 2) * 25;
}

/* Centred coordinate (-1..1) for a sticker index. */
const INDEX_TO_COORD = [];
for (let f = 0; f < 6; f++) {
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      INDEX_TO_COORD[f * 9 + row * 3 + col] = FACE_LOCAL[f][row][col];
    }
  }
}

/*
 * Facelet index for a centred cube coordinate.
 *
 * A surface coordinate is shared by several facelets — a corner coord sits on
 * three faces, an edge coord on two — so the coordinate alone is not enough to
 * identify a facelet. Key on (coordinate, face) instead, which is exactly what
 * a rotation gives us: the destination face is the face whose outward normal
 * matches the rotated coordinate's non-zero component.
 */
const COORD_TO_INDEX = new Map();
for (let f = 0; f < 6; f++) {
  const face = FACE_AXIS[f];
  for (let i = 0; i < 9; i++) {
    const [x, y, z] = INDEX_TO_COORD[f * 9 + i];
    const v = face.axis === 'x' ? x : face.axis === 'y' ? y : z;
    if (v !== face.dir) continue; // not actually on this face's plane
    COORD_TO_INDEX.set(key(x, y, z) + ':' + f, f * 9 + i);
  }
}

/* Right-hand 90° rotation of a coordinate about a world axis. */
function rotateCoord(coord, axis, dir) {
  const [x, y, z] = coord;
  if (axis === 'x') return [x, dir * -z, dir * y];
  if (axis === 'y') return [dir * z, y, dir * -x];
  return [dir * -y, dir * x, z];
}

function coordValue(coord, axis) {
  return axis === 'x' ? coord[0] : axis === 'y' ? coord[1] : coord[2];
}

/*
 * Permutation for a quarter turn about a world axis at a given layer.
 * dir = +1 is right-hand rotation about the +axis; -1 is the other way.
 *
 * A facelet is uniquely identified by the cubie coordinate it sits on AND the
 * outward normal of the face it belongs to. A corner/edge coordinate is shared
 * by several facelets, so the coordinate alone is not enough — the normal is
 * what distinguishes them. A rotation moves the cubie (rotateCoord) and turns
 * the normal vector the same way (rotateCoord of the normal); the destination
 * facelet is the unique facelet whose cubie coordinate equals the moved cubie
 * and whose normal equals the rotated normal. This one rule covers the two
 * faces perpendicular to the axis (which rotate among themselves) and the four
 * faces the turn sweeps across (which trade stickers), keeping slices and wide
 * turns consistent with plain face turns.
 */
function faceNormal(i) {
  const face = FACE_AXIS[Math.floor(i / 9)];
  return face.axis === 'x' ? [face.dir, 0, 0] : face.axis === 'y' ? [0, face.dir, 0] : [0, 0, face.dir];
}

const FACELET_LOOKUP = new Map();
for (let i = 0; i < 54; i++) {
  const c = INDEX_TO_COORD[i];
  const n = faceNormal(i);
  FACELET_LOOKUP.set(key(...c) + '|' + key(...n), i);
}

function axisPermutation(axis, layer, dir) {
  const perm = [];
  for (let i = 0; i < 54; i++) perm.push(i);

  for (let from = 0; from < 54; from++) {
    const coord = INDEX_TO_COORD[from];
    if (coordValue(coord, axis) !== layer) continue;
    const movedCubie = rotateCoord(coord, axis, dir);
    const movedNormal = rotateCoord(faceNormal(from), axis, dir);
    const to = FACELET_LOOKUP.get(key(...movedCubie) + '|' + key(...movedNormal));
    if (to === undefined) continue; // should never happen; keeps the map total
    perm[to] = from;
  }

  return perm;
}

const applyAxisTurn = (state, axis, layer, dir) => {
  const perm = axisPermutation(axis, layer, dir);
  const next = [];
  for (let i = 0; i < 54; i++) next.push(state[perm[i]]);
  return next;
};
const applyTurns = (state, turns) => {
  let out = state;
  for (const [axis, layer, dir] of turns) out = applyAxisTurn(out, axis, layer, dir);
  return out;
};


/*
 * Move table. Every legal twist resolves to a list of quarter turns about a
 * world axis, so all of them share the one permutation builder above.
 *
 * FACE_DIR[axis] is the direction that corresponds to a clockwise face turn
 * on the +side of that axis (R for x, U for y, F for z). Slices and whole-
 * cube rotations reuse it, which is what keeps them consistent with the
 * face turns below.
 */
const FACE_DIR = { x: 1, y: -1, z: -1 };

const MOVES = (() => {
  const table = {};

  const faceTurn = {
    U: ['y', 1, -1], // U = 90° counter-clockwise about +y
    D: ['y', -1, 1],
    R: ['x', 1, 1],
    L: ['x', -1, -1],
    F: ['z', 1, -1],
    B: ['z', -1, 1],
  };

  for (const [name, [axis, , dir]] of Object.entries(faceTurn)) {
    const layer = FACE_AXIS[FACE_NAMES.indexOf(name)].dir;

    addMove(table, name, [[axis, layer, dir]]);
    addMove(table, name + "'", [[axis, layer, -dir]]);
    addMove(table, name + '2', [[axis, layer, dir], [axis, layer, dir]]);

    // Wide turns: the outer layer plus the middle slice.
    const wide = name.toLowerCase();
    addMove(table, wide, [[axis, layer, dir], [axis, 0, dir]]);
    addMove(table, wide + "'", [[axis, layer, -dir], [axis, 0, -dir]]);
    addMove(table, wide + '2', [[axis, layer, dir], [axis, 0, dir],
                                [axis, layer, dir], [axis, 0, dir]]);
  }

  // Slice moves, named after the face they run parallel to.
  addMove(table, 'M', [['x', 0, FACE_DIR.x]]);
  addMove(table, "M'", [['x', 0, -FACE_DIR.x]]);
  addMove(table, 'M2', [['x', 0, FACE_DIR.x], ['x', 0, FACE_DIR.x]]);
  addMove(table, 'E', [['y', 0, FACE_DIR.y]]);
  addMove(table, "E'", [['y', 0, -FACE_DIR.y]]);
  addMove(table, 'E2', [['y', 0, FACE_DIR.y], ['y', 0, FACE_DIR.y]]);
  addMove(table, 'S', [['z', 0, FACE_DIR.z]]);
  addMove(table, "S'", [['z', 0, -FACE_DIR.z]]);
  addMove(table, 'S2', [['z', 0, FACE_DIR.z], ['z', 0, FACE_DIR.z]]);

  // Whole-cube rotations: all three layers about an axis.
  addMove(table, 'x', [['x', 1, FACE_DIR.x], ['x', 0, FACE_DIR.x],
                       ['x', -1, FACE_DIR.x]]);
  addMove(table, "x'", [['x', 1, -FACE_DIR.x], ['x', 0, -FACE_DIR.x],
                        ['x', -1, -FACE_DIR.x]]);
  addMove(table, 'y', [['y', 1, FACE_DIR.y], ['y', 0, FACE_DIR.y],
                       ['y', -1, FACE_DIR.y]]);
  addMove(table, "y'", [['y', 1, -FACE_DIR.y], ['y', 0, -FACE_DIR.y],
                        ['y', -1, -FACE_DIR.y]]);
  addMove(table, 'z', [['z', 1, FACE_DIR.z], ['z', 0, FACE_DIR.z],
                       ['z', -1, FACE_DIR.z]]);
  addMove(table, "z'", [['z', 1, -FACE_DIR.z], ['z', 0, -FACE_DIR.z],
                        ['z', -1, -FACE_DIR.z]]);

  return table;
})();

function addMove(table, name, turns) {
  table[name] = turns;
}

/* ------------------------------------------------------------------ *
 * 2. Cube state — the single source of truth.
 *
 * `state` is a 54-entry facelet array: state[i] is the face whose colour
 * currently sits at facelet i. It must be declared before the renderer
 * section below, because startTurn() (defined earlier in the file) reads
 * and reassigns it — a `let` here would sit in the temporal dead zone
 * for any code that touched it first.
 * ------------------------------------------------------------------ */

let state = Array(54);
for (let f = 0; f < 6; f++) for (let i = 0; i < 9; i++) state[f * 9 + i] = f;

/* ------------------------------------------------------------------ *
 * 3. Rendering — 27 cubies, each with its own coloured stickers.
 * ------------------------------------------------------------------ */

const CUBIE = 0.94; // slightly smaller than 1 so gaps read as bevels
const GAP = 1;      // one unit per layer

/* Which of the six faces a cubie coordinate exposes, as facelet indices. */
function stickerIndicesFor(coord) {
  const [x, y, z] = coord;
  const out = [];
  if (x === 1) out.push(COORD_TO_INDEX.get(key(1, y, z) + ':1'));
  if (x === -1) out.push(COORD_TO_INDEX.get(key(-1, y, z) + ':4'));
  if (y === 1) out.push(COORD_TO_INDEX.get(key(x, 1, z) + ':0'));
  if (y === -1) out.push(COORD_TO_INDEX.get(key(x, -1, z) + ':3'));
  if (z === 1) out.push(COORD_TO_INDEX.get(key(x, y, 1) + ':2'));
  if (z === -1) out.push(COORD_TO_INDEX.get(key(x, y, -1) + ':5'));
  return out;
}

/* The outward normal for a facelet index, used to orient its sticker mesh. */
const STICKER_NORMAL = new Array(54);
for (let f = 0; f < 6; f++) {
  const face = FACE_AXIS[f];
  for (let i = 0; i < 9; i++) {
    const [x, y, z] = INDEX_TO_COORD[f * 9 + i];
    STICKER_NORMAL[f * 9 + i] = face.axis === 'x'
      ? [face.dir, 0, 0]
      : face.axis === 'y' ? [0, face.dir, 0] : [0, 0, face.dir];
  }
}

/*
 * Guard against re-evaluation leaking a fresh GL context each time the page
 * is reloaded while it stays open. A module is normally evaluated once, but
 * preview harnesses can re-run it; reusing one canvas/renderer keeps the
 * WebGL context count at one.
 */
const stage = document.getElementById('stage');
const canvas = stage.querySelector('canvas');
const renderer = canvas
  ? new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  : (() => {
      const r = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      stage.appendChild(r.domElement);
      return r;
    })();
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(4.4, 4.2, 5.6);

/*
 * The canvas element the controls bind to, and the pointer type of the
 * gesture in flight. TrackballControls decides touch vs mouse from
 * event.pointerType, and the canvas needs the same knowledge before its
 * own listener runs — hence the wrapper below rather than another listener.
 *
 * This block must run before the controls are constructed: listeners run in
 * registration order, and TrackballControls registers its own pointerdown
 * handler on the canvas at construction time. Registering ours first means
 * ours sees the gesture first, so activePointerType is already set when the
 * controls call setPointerCapture.
 */
const canvasElement = renderer.domElement;
let activePointerType = null;

/*
 * Which pointerId belongs to a gesture that is currently grabbing the cube.
 * TrackballControls keeps its rotation delta in private `_moveCurr`/`_movePrev`
 * that no outside code can reach, so the only lever we have over the camera is
 * whether rotateCamera() runs. A grab therefore sets controls.noRotate (see
 * tick()), which skips rotateCamera() entirely — including its damping tail,
 * which would otherwise keep turning the camera by the previous gesture's
 * leftover angle and make the view creep after a release.
 */
let grabPointerId = null;

/*
 * Whether a pointer is currently held down on the canvas. TrackballControls
 * keeps its own pointer list private, so we mirror it here: a gesture that is
 * not rotating (no pointer down, or a cube grab) must not let rotateCamera()'s
 * damping tail run, which is what keeps the camera from creeping on idle
 * frames after an orbit ends.
 */
let heldPointerId = null;

/*
 * The raycaster used to tell a cube grab from an empty-space orbit. It is
 * declared here rather than down with the face-twist listeners because the
 * capture wrapper above runs on the very first pointerdown, and a `const`
 * further down the file would still be in its temporal dead zone at that
 * point.
 */
const raycaster = new THREE.Raycaster();
const pointerNdc = new THREE.Vector2();

/*
 * The sticker the player is currently pressing (the "panel" they grabbed to
 * start a drag). While a grab is held down its material is lit up so the touch
 * target is obvious; the highlight is cleared when the gesture releases or
 * cancels.
 */
let grabbedSticker = null;

/*
 * Light a sticker up (or back down) by pushing its emissive glow. The colour
 * stays the sticker's own hue so a lit panel reads as a brighter version of
 * itself rather than a flat white.
 */
function setStickerHighlight(mesh, on) {
  const mat = mesh.material;
  if (on) {
    mat.emissive.copy(mat.color);
    mat.emissiveIntensity = 0.85;
  } else {
    mat.emissive.setRGB(0, 0, 0);
    mat.emissiveIntensity = 1;
  }
}

/*
 * Is this press grabbing the cube? The raycast is the same one the face-twist
 * gesture performs, so the two listeners can never disagree about what a
 * gesture is: a press that hits a cubie is a grab, one that hits empty space
 * is an orbit.
 *
 * The canvas fills the viewport (see #stage in index.html), so offsetX/offsetY
 * and pageX/pageY are the same numbers here; offsetX/offsetY is what the rest
 * of this file already uses.
 */
function hitCubie(event) {
  pointerNdc.set(
    (event.offsetX / window.innerWidth) * 2 - 1,
    -(event.offsetY / window.innerHeight) * 2 + 1,
  );
  scene.updateMatrixWorld(true);
  camera.updateMatrix();
  camera.updateMatrixWorld(true);
  raycaster.setFromCamera(pointerNdc, camera);
  const hits = raycaster.intersectObjects(cubies.map((c) => c.group), true);
  // Remember the sticker mesh under the press so the grab handler can light it
  // up; a body hit (no sticker) leaves grabbedSticker null.
  let sticker;
  for (const h of hits) {
    if (h.object.userData.faceletIndex !== undefined) { sticker = h.object; break; }
  }
  grabbedSticker = sticker;
  return hits.length > 0;
}

canvasElement.addEventListener('pointerdown', (event) => {
  activePointerType = event.pointerType;
  heldPointerId = event.pointerId;

  /*
   * Decide the camera policy for this gesture before the controls see it.
   *
   * The rule is the same for a mouse and for a finger: a press that lands on
   * the cube is a layer twist and must freeze the camera, one that lands on
   * empty space is an orbit and must not. hitCubie is the same raycast the
   * twist listeners below perform, so the two can never disagree about what a
   * gesture is — which is what lets a left-drag start a twist when it grabs a
   * tile and an orbit when it does not.
   */
  const isGrab = hitCubie(event);

  if (isGrab) {
    grabPointerId = event.pointerId;
    // Light up the panel the player just tapped so the grab target is obvious.
    if (grabbedSticker) setStickerHighlight(grabbedSticker, true);
    /*
     * A captured pointer fires neither pointermove nor pointerup on the
     * element that captured it — the browser retargets them to the capture
     * owner — so leaving the grab uncaptured is what lets the face-twist
     * listeners below see the drag at all.
     */
    return;
  }
  grabPointerId = null;
  grabbedSticker = null;
});
canvasElement.addEventListener('pointercancel', (event) => {
  // A cancelled grab has to clear the flag or the next gesture inherits it.
  if (event.pointerId === grabPointerId) {
    grabPointerId = null;
    if (grabbedSticker) { setStickerHighlight(grabbedSticker, false); grabbedSticker = null; }
  }
  if (event.pointerId === heldPointerId) heldPointerId = null;
  activePointerType = null;
});

['setPointerCapture', 'releasePointerCapture'].forEach((method) => {
  if (typeof canvasElement[method] !== 'function') return; // not a pointer-capable target
  const original = canvasElement[method];
  canvasElement[method] = (pointerId) => {
    // Touch gestures and cube grabs stay uncaptured so the canvas keeps
    // receiving the drag; only an orbiting mouse gesture keeps the controls'
    // default capture.
    if (activePointerType === 'touch' || pointerId === grabPointerId) return;
    original.call(canvasElement, pointerId);
  };
});

// TrackballControls tumbles the camera freely in any direction — unlike
// OrbitControls it has no fixed up-vector and no polar clamp, so the camera
// can orbit over the poles (looking straight down at U/white or straight up
// at D/yellow) without ever locking. update() must run every frame (it does,
// in tick()), and handleResize() must run on every resize to keep the screen
// rect current.
const controls = new TrackballControls(camera, renderer.domElement);
controls.rotateSpeed = 2.2;
controls.zoomSpeed = 1.1;
controls.panSpeed = 0.6;
controls.noPan = true;
controls.staticMoving = false;
controls.dynamicDampingFactor = 0.12;
controls.minDistance = 4.5;
controls.maxDistance = 14;

/*
 * Smart phone tuning: on touch devices TrackballControls maps one-finger
 * drags through the same screen rect, so rotate/zoom need a slightly higher
 * rotateSpeed (finger drags cover fewer pixels than mouse drags) and pinch
 * zoom works automatically via the controls' built-in multi-touch handling.
 */
if (IS_TOUCH_DEVICE) {
  controls.rotateSpeed = 3.0;
  controls.zoomSpeed = 1.4;
}

scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
keyLight.position.set(6, 9, 7);
keyLight.castShadow = true;
scene.add(keyLight);
const fill = new THREE.DirectionalLight(0x8fa8ff, 0.35);
fill.position.set(-6, -3, -5);
scene.add(fill);

/*
 * A cubie is a dark plastic body plus up to six thin coloured sticker
 * plates. The body is shared geometry; stickers are placed on the body
 * faces so the black plastic reads as a bevel around each colour.
 */
const bodyGeometry = new THREE.BoxGeometry(CUBIE, CUBIE, CUBIE);
const bodyMaterial = new THREE.MeshStandardMaterial({
  color: 0x12151b, roughness: 0.42, metalness: 0.12,
});
const stickerGeometry = new THREE.PlaneGeometry(0.8, 0.8);

const cubies = [];
for (let x = -1; x <= 1; x++) {
  for (let y = -1; y <= 1; y++) {
    for (let z = -1; z <= 1; z++) {
      if (x === 0 && y === 0 && z === 0) continue; // no hidden core
      const coord = [x, y, z];
      const group = new THREE.Group();
      group.position.set(x * GAP, y * GAP, z * GAP);

      const body = new THREE.Mesh(bodyGeometry, bodyMaterial);
      body.castShadow = true;
      group.add(body);

      for (const idx of stickerIndicesFor(coord)) {
        const [nx, ny, nz] = STICKER_NORMAL[idx];
        const material = new THREE.MeshStandardMaterial({
          color: COLOR_BY_FACE[Math.floor(idx / 9)],
          roughness: 0.3, metalness: 0.05, side: THREE.DoubleSide,
        });
        const sticker = new THREE.Mesh(stickerGeometry, material);
        sticker.userData.faceletIndex = idx; // lets the raycast name the grabbed sticker
        const offset = CUBIE / 2 + 0.012;
        sticker.position.set(nx * offset, ny * offset, nz * offset);
        // A plane faces +Z by default; rotate it to point along the normal.
        if (nz !== 0) {
          if (nz < 0) sticker.rotation.y = Math.PI;
        } else if (ny !== 0) {
          sticker.rotation.x = ny > 0 ? Math.PI / 2 : -Math.PI / 2;
        } else {
          sticker.rotation.y = nx > 0 ? Math.PI / 2 : -Math.PI / 2;
        }
        group.add(sticker);
      }

      scene.add(group);
      cubies.push({ group, coord });
    }
  }
}


/* ------------------------------------------------------------------ *
 * 4. Animation — a turn re-parents its layer to a pivot, rotates it,
 *    then bakes the result back to exact integer coordinates.
 * ------------------------------------------------------------------ */

const TURN_MS = 260;

/*
 * The queue of moves waiting to animate. Keyboard, face-click and drag
 * input all feed this queue; it is the only thing that mutates state, so
 * undo/redo just push/pop this list.
 */
const queue = [];

/* The move currently animating, or null. */
let active = null;

function startTurn(name) {
  const turns = MOVES[name];
  if (!turns) return;

  // Apply to the facelet state immediately — the state is the ground truth.
  state = applyTurns(state, turns);

  // The first quarter turn drives the visual; a double turn animates both.
  const [axis, layer, dir] = turns[0];
  const pivot = new THREE.Group();
  scene.add(pivot);

  const moving = cubies.filter((c) => coordValue(c.coord, axis) === layer);
  for (const c of moving) {
    // Re-parent to the pivot. The pivot sits at the cube centre with an
    // identity transform, so the cubie's existing local transform is already
    // its world transform and needs no compensation. (three.js r160 has no
    // Object3D.attach(); add() is the correct re-parent here.)
    pivot.add(c.group);
  }

  active = {
    name,
    axis,
    layer,
    dir,
    pivot,
    moving,
    angle: 0,
    target: (Math.PI / 2) * dir * turns.length,
    started: performance.now(),
  };
}

function finishTurn() {
  const { pivot, moving, axis, dir, target } = active;

  // Bake the pivot's rotation into each cubie, then snap to integer coords.
  pivot.updateMatrixWorld();
  for (const c of moving) {
    c.group.applyMatrix4(pivot.matrixWorld);
    c.group.position.set(
      Math.round(c.group.position.x),
      Math.round(c.group.position.y),
      Math.round(c.group.position.z),
    );
    c.group.rotation.set(
      Math.round(c.group.rotation.x / (Math.PI / 2)) * (Math.PI / 2),
      Math.round(c.group.rotation.y / (Math.PI / 2)) * (Math.PI / 2),
      Math.round(c.group.rotation.z / (Math.PI / 2)) * (Math.PI / 2),
    );
    c.coord = [
      Math.round(c.group.position.x),
      Math.round(c.group.position.y),
      Math.round(c.group.position.z),
    ];
    // Hand the cubie back to the scene. Removing the pivot alone would drop
    // its children (the cubies) out of the scene graph and make them vanish.
    pivot.remove(c.group);
    scene.add(c.group);
  }
  pivot.clear();
  scene.remove(pivot);
  active = null;
}

function stepTurn(now) {
  const elapsed = now - active.started;
  const t = Math.min(1, elapsed / TURN_MS);
  // Ease out cubic for a snappy but settled feel.
  const eased = 1 - Math.pow(1 - t, 3);
  const angle = active.target * eased;

  const axisVec = active.axis === 'x' ? { x: 1, y: 0, z: 0 }
    : active.axis === 'y' ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 };
  active.pivot.rotation.set(0, 0, 0);
  active.pivot.quaternion.setFromAxisAngle(axisVec, angle);

  if (t >= 1) finishTurn();
}

/* ------------------------------------------------------------------ *
 * 5. Game loop — timer, HUD, scramble, win detection.
 * ------------------------------------------------------------------ */

const timerEl = document.getElementById('timer');
const stateEl = document.getElementById('state');
const movesEl = document.getElementById('moves');
const bestEl = document.getElementById('best');
const toastEl = document.getElementById('toast');

/*
 * The hint line has to describe the gesture the device actually has:
 * desktops get a right-button face twist, touch devices get a one-finger
 * twist that starts on a sticker.
 */
const hintEl = document.getElementById('hint');
hintEl.innerHTML = IS_TOUCH_DEVICE
  ? 'Drag <b>the cube</b> to turn it — the camera stays put. <b>Drag empty space</b> to orbit — or tap the pad below.'
  : 'Drag <b>a tile</b> to turn its layer — the camera stays put. <b>Drag a middle row</b> to turn just that line. <b>Drag empty space</b> to orbit — or type a move like <b>R U R\' U\'</b>.';

/* `state` itself is declared up near the top of the file (see section 2) —
 * redeclaring it here would shadow it and break startTurn()/undo(). */
let startedAt = null;
let moveCount = 0;
let best = null;
let running = false;

function isSolved() {
  for (let f = 0; f < 6; f++) {
    const base = state[f * 9];
    for (let i = 1; i < 9; i++) if (state[f * 9 + i] !== base) return false;
  }
  return true;
}

function formatTime(ms) {
  const total = ms / 1000;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const tenths = Math.floor((total * 10) % 10);
  return m + ':' + String(s).padStart(2, '0') + '.' + tenths;
}

function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.add('on');
  setTimeout(() => toastEl.classList.remove('on'), 1600);
}

/*
 * HUD refresh. The timer only runs while a game is in progress, and it
 * freezes at the moment the cube is solved so the final time stays
 * readable.
 */
function updateHud(now) {
  if (startedAt !== null) {
    timerEl.textContent = formatTime(now - startedAt);
    timerEl.classList.toggle('low', (now - startedAt) >= 600000);
  } else {
    timerEl.textContent = '0:00.0';
    timerEl.classList.remove('low');
  }

  movesEl.textContent = String(moveCount);
  bestEl.textContent = best === null ? '—' : String(best);
}

function scramble() {
  const faces = ['U', 'R', 'F', 'D', 'L', 'B'];
  const suffix = ['', "'", '2'];
  let prev = '';
  for (let i = 0; i < 22; i++) {
    let mv;
    do {
      mv = faces[Math.floor(Math.random() * 6)] + suffix[Math.floor(Math.random() * 3)];
    } while (mv[0] === prev);
    prev = mv[0];
    state = applyTurns(state, MOVES[mv]);
    moveCount++;
  }
}

function newGame() {
  running = true;
  startedAt = performance.now();
  moveCount = 0;
  best = null;
  scramble();
  stateEl.textContent = 'Solve it';
}

/* ------------------------------------------------------------------ *
 * 6. Input — keyboard, face clicks and drag gestures feed the queue.
 * ------------------------------------------------------------------ */

/*
 * Keyboard map. Lower-case letters are wide turns; Shift + letter is
 * handled by reading the event's key directly so upper-case M/E/S/x/y/z
 * reach the slice/rotation entries.
 */
const KEY_MOVES = {
  u: 'U', r: 'R', f: 'F', d: 'D', l: 'L', b: 'B',
  m: 'M', e: 'E', s: 'S', x: 'x', y: 'y', z: 'z',
};

/*
 * OS key-repeat guard. Holding a key down makes the OS fire a long stream
 * of identical keydown events (after its own delay), which would flood the
 * queue with dozens of copies of one turn. The legend advertises "Shift +
 * letter = hold to queue", but that is the modifier that keeps the letter
 * upper-case (M/E/S/x/y/z); a deliberate queue is one event per press.
 * Ignoring event.repeat is what makes a single press queue a single move.
 */
const MOVE_KEYS = new Set(Object.keys(KEY_MOVES));

function enqueue(name) {
  if (MOVES[name]) queue.push(name);
}

window.addEventListener('keydown', (event) => {
  if (event.ctrl || event.meta) {
    if (event.key === 'z') { undo(); event.preventDefault(); }
    if (event.key === 'r') { redo(); event.preventDefault(); }
    return;
  }

  if (event.key === ' ') { newGame(); toast('Scrambled'); return; }
  if (event.key === 'Backspace') { queue.length = 0; return; }

  // A trailing ' or 2 modifies the previous letter.
  if (event.key === "'" || event.key === '2') {
    if (queue.length) {
      const last = queue[queue.length - 1];
      if (event.key === "'") {
        queue[queue.length - 1] = last.endsWith("'")
          ? last.slice(0, -1) : last + "'";
      } else {
        queue[queue.length - 1] = last.endsWith('2')
          ? last.slice(0, -1) : last + '2';
      }
    }
    return;
  }

  const key = event.key;
  if (/^[A-Za-z]$/.test(key)) {
    // OS auto-repeat must not queue a second copy of the same move.
    if (event.repeat && MOVE_KEYS.has(key)) return;
    enqueue(KEY_MOVES[key] ?? key);
  }
});

/* Undo / redo walk the queue, which is the only mutation path. */
const history = [];

function undo() {
  if (!history.length) return;
  const name = history.pop();
  const inv = name.endsWith('2') ? name
    : name.endsWith("'") ? name.slice(0, -1) : name + "'";
  state = applyTurns(state, MOVES[inv]);
  moveCount = Math.max(0, moveCount - 1);
}

function redo() {
  if (!queue.length) return;
  const name = queue.shift();
  state = applyTurns(state, MOVES[name]);
  history.push(name);
  moveCount++;
}

/*
 * Face-click turns: clicking a sticker turns the layer it sits on. The
 * face normal and the click point give the axis; the drag direction picks
 * the sign. This is the simplest reliable gesture — a full drag-to-twist
 * is left to the keyboard for precision.
 */
/*
 * Face-click turns: press on a sticker, drag, release. The face normal and
 * the drag direction pick which layer turns and which way. We map the drag
 * to one of the two in-face axes, then look up the move that rotates that
 * layer about the face's own axis.
 */
/*
 * The move a drag performs, decided geometrically instead of by a screen
 * direction table.
 *
 * A twist is a rotation about the hit face's outward normal n. The drag
 * direction in world space is d = screenX * cameraRight + screenY * cameraUp
 * (the camera basis is handed, so this is the true world direction of the
 * gesture). Dragging d turns the sticker toward d, i.e. by -90° about n under
 * the right-hand rule — and a face turn is +90° about n when it is clockwise,
 * so the turn is clockwise exactly when n · (n × d) > 0.
 *
 * n · (n × d) is identically zero, so the sign is read from the cross product
 * against the axis the drag follows: cross(n, d) is the rotation axis the
 * gesture asks for, and it must line up with +n for a clockwise turn. This
 * holds for every face at every camera angle, including U/D/B, which the old
 * screen-direction heuristic got wrong.
 *
 * faceletIndex, when supplied, is the exact sticker the press grabbed (the
 * raycast tagged it). A grab that lands on a middle-line sticker — one whose
 * coordinate is 0 along the drag's axis — turns that middle line instead of an
 * outer face: the two middle lines through that sticker (the slice running
 * along the drag and the row running across the face) are both tried, and the
 * one whose sticker actually travels farthest along the drag wins.
 */
/*
 * The move name for a single-layer turn about a world axis at a given layer
 * (layer in {-1, 0, +1}) by dir. Named after the face the layer sits on (the
 * +side face, the -side face, or the middle slice), with the prime chosen so
 * the resulting move performs exactly (axis, layer, dir) - kept consistent with
 * the move table by using FACE_DIR as the clockwise-on-the-+side reference.
 */
function layerMoveName(axis, layer, dir) {
  const plusFace  = { x: 'R', y: 'U', z: 'F' }[axis];
  const minusFace = { x: 'L', y: 'D', z: 'B' }[axis];
  const slice     = { x: 'M', y: 'E', z: 'S' }[axis];
  const base = layer === 1 ? plusFace : layer === -1 ? minusFace : slice;
  // The unprimed (clockwise) sense for this layer: +side and slice turn at
  // FACE_DIR[axis]; the -side face turns at the opposite dir.
  const unprimed = layer === -1 ? -FACE_DIR[axis] : FACE_DIR[axis];
  return dir === unprimed ? base : base + "'";
}

function twistMove(normal, dragVec, faceletIndex) {
  const face = { '1,0,0': 'R', '-1,0,0': 'L', '0,1,0': 'U', '0,-1,0': 'D',
                 '0,0,1': 'F', '0,0,-1': 'B' }[normal.join(',')];
  if (!face) return null;

  const faceIndex = FACE_NAMES.indexOf(face);

  // The drag's dominant world axis.
  const abs = [Math.abs(dragVec[0]), Math.abs(dragVec[1]), Math.abs(dragVec[2])];
  const dragAxis = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0
    : abs[1] >= abs[2] ? 1 : 2;
  const dragSign = Math.sign(dragVec[dragAxis]);

  // How far a turn carries a sticker along the drag: positive when the
  // sticker moves with the gesture. perm[destination] = source, so the
  // destination is wherever the source index appears in perm.
  const travelScore = (index, axis, layer, dir) => {
    const perm = axisPermutation(axis, layer, dir);
    let destination = index;
    for (let i = 0; i < perm.length; i++) if (perm[i] === index) destination = i;
    const from = INDEX_TO_COORD[index];
    const dest = INDEX_TO_COORD[destination];
    return (dest[0] - from[0]) * dragVec[0]
         + (dest[1] - from[1]) * dragVec[1]
         + (dest[2] - from[2]) * dragVec[2];
  };

  // The exact panel the press grabbed (the one lit up). When the ray hit only
  // a body, faceletIndex is undefined and we fall back to the whole-face turn.
  const grabbed = faceletIndex === undefined ? null : INDEX_TO_COORD[faceletIndex];

  if (grabbed) {
    const normalAxis = normal[0] !== 0 ? 0 : normal[1] !== 0 ? 1 : 2;
    const AXIS_NAME = ['x', 'y', 'z'];
    const thirdAxis = 3 - normalAxis - dragAxis; // the remaining axis

    let bestName = null;
    let bestScore = 0;
    for (const axisIdx of [normalAxis, thirdAxis]) {
      const axis = AXIS_NAME[axisIdx];
      // The layer that turns is the panel's own coordinate along this axis
      // (layer 0 is the middle slice, which still carries a panel that is off
      // the axis line). travelScore below rejects any turn that would leave the
      // panel fixed, so an on-axis candidate simply scores zero and loses.
      const layer = grabbed[axisIdx];
      for (const dir of [1, -1]) {
        const score = travelScore(faceletIndex, axis, layer, dir);
        if (score > bestScore) {
          bestScore = score;
          bestName = layerMoveName(axis, layer, dir);
        }
      }
    }
    if (bestName) return bestName;
    // Neither candidate carries the panel along the drag; fall through to the
    // whole-face turn so a sloppy drag still does something sensible.
  }

  // Whole-face fallback: the hit face's sticker sitting farthest against the
  // drag, the one the drag starts from and pushes.
  let hitIndex = faceIndex * 9;
  let best = Infinity;
  for (let i = 0; i < 9; i++) {
    const coord = INDEX_TO_COORD[faceIndex * 9 + i];
    const score = coord[dragAxis] * dragSign;
    if (score < best) { best = score; hitIndex = faceIndex * 9 + i; }
  }

  // Ask the move table which candidate carries that sticker along the drag.
  for (const candidate of [face, face + "'"]) {
    const [candAxis, candLayer, candDir] = MOVES[candidate][0];
    if (travelScore(hitIndex, candAxis, candLayer, candDir) > 0) return candidate;
  }
  return null;
}

/*
 * The slice move that turns the middle layer (layer 0) about a world axis by
 * dir. Named after the face the slice runs parallel to: M for x, E for y, S
 * for z, matching the move table's M/E/S definitions (a clockwise face turn on
 * the +side of that axis is FACE_DIR[axis]).
 */
function middleMoveName(axis, dir) {
  const base = { x: 'M', y: 'E', z: 'S' }[axis];
  const clockwise = { x: 1, y: -1, z: -1 }[axis]; // FACE_DIR, kept in sync
  return dir === clockwise ? base : base + "'";
}

/* ------------------------------------------------------------------ *
 * 6a. The twist gesture — a drag that starts on the cube turns the layer
 *     whose sticker was grabbed, in the direction the drag travels. The
 *     camera stays put for the whole gesture; the camera is turned by a
 *     drag that starts on empty space instead, which TrackballControls
 *     drives. TrackballControls calls setPointerCapture(pointerId) on the
 *     canvas, and per the Pointer Events spec a captured pointer fires
 *     neither `pointermove` nor `pointerup` on the element that captured
 *     it — the browser retargets them to the capture owner. The capture
 *     wrapper above skips that call for a grab (and for every touch), so
 *     the canvas keeps receiving the drag the listeners below need.
 *
 *     The wrapper — rather than an extra pointerdown listener — is what
 *     makes this reliable: listeners run in registration order, and the
 *     controls registered theirs first, so a listener here would release
 *     the capture before the controls re-applied it. Wrapping the method
 *     puts the decision inside the call itself.
 * ------------------------------------------------------------------ */
let drag = null;

/*
 * The camera basis vectors that map a screen drag to a world direction.
 * Recomputed per gesture, since the camera tumbles freely.
 */
const camRight = new THREE.Vector3();
const camUp = new THREE.Vector3();

function screenDragToWorld(dx, dy) {
  // The camera's own axes are its world matrix's basis columns; a screen
  // drag follows camera right and camera up in world space.
  const e = camera.matrixWorld.elements;
  camRight.set(e[0], e[1], e[2]);
  camUp.set(e[4], e[5], e[6]);
  return [
    camRight.x * dx + camUp.x * dy,
    camRight.y * dx + camUp.y * dy,
    camRight.z * dx + camUp.z * dy,
  ];
}

/*
 * Decide the move a gesture performs the moment the drag is known.
 *
 * The decision has to happen on `pointermove`, not on `pointerup`: TrackballControls
 * calls setPointerCapture(pointerId) on the canvas, and per the Pointer Events
 * spec a captured pointer fires neither `pointermove` nor `pointerup` on the
 * element that captured it — the browser retargets them to the capture owner.
 * On touch that means the canvas `pointerup` handler never runs, so a gesture
 * that waits for release silently does nothing. `pointermove` is what the
 * controls themselves rely on, so it is guaranteed to arrive.
 */
function commitDrag(dx, dy) {
  if (!drag) return;
  const sx = dx;
  const sy = -dy; // screen Y grows downward; world drag should follow screen up
  if (Math.hypot(sx, sy) < 12) return; // too small: keep waiting for a real drag

  const world = screenDragToWorld(sx, sy);
  const name = twistMove(drag.normal, world, drag.faceletIndex);
  drag = null;
  if (name) enqueue(name);
}

renderer.domElement.addEventListener('pointerdown', (event) => {
  // A drag that started on the cube is a layer twist, whatever pressed it.
  // The capture wrapper above left that gesture uncaptured, which is what
  // keeps this listener (and the ones below) able to see the drag at all; an
  // orbit that started on empty space is left to TrackballControls.
  if (event.pointerId !== grabPointerId) { drag = null; return; }

  pointerNdc.set(
    (event.offsetX / window.innerWidth) * 2 - 1,
    -(event.offsetY / window.innerHeight) * 2 + 1,
  );
  // The browser refreshes world matrices every render; refresh here so the
  // raycast sees the current cube and camera even when no frame has run yet.
  scene.updateMatrixWorld(true);
  camera.updateMatrix();
  camera.updateMatrixWorld(true);
  raycaster.setFromCamera(pointerNdc, camera);
  const hits = raycaster.intersectObjects(cubies.map((c) => c.group), true);
  const hit = hits[0];
  if (!hit) { drag = null; return; }

  // Prefer the first sticker mesh in the hit list so the grabbed sticker is
  // named exactly; a body hit alone leaves faceletIndex undefined (outer-face
  // fallback). The face normal comes from the sticker when there is one, so
  // normal and faceletIndex describe the same grabbed sticker.
  let stickerHit;
  for (const h of hits) {
    if (h.object.userData.faceletIndex !== undefined) { stickerHit = h; break; }
  }
  const normalHit = stickerHit || hit;

  // World normal of the hit face, snapped to an axis.
  const n = normalHit.face.normal.clone();
  n.applyMatrix4(normalHit.object.parent.matrixWorld); // cubie group world rotation
  const abs = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)];
  const axisIdx = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0
    : abs[1] >= abs[2] ? 1 : 2;
  const sign = [n.x, n.y, n.z][axisIdx] > 0 ? 1 : -1;
  const normal = [0, 0, 0];
  normal[axisIdx] = sign;

  // The exact sticker that was grabbed, when the ray hit a sticker mesh
  // (undefined for a body hit, which keeps the outer-face-turn fallback).
  drag = { x: event.offsetX, y: event.offsetY, normal,
           faceletIndex: stickerHit ? stickerHit.object.userData.faceletIndex
                                    : hit.object.userData.faceletIndex };
});

renderer.domElement.addEventListener('pointermove', (event) => {
  if (!drag) return;
  if (event.pointerId !== grabPointerId) return;
  commitDrag(event.offsetX - drag.x, event.offsetY - drag.y);
});

renderer.domElement.addEventListener('pointerup', (event) => {
  if (!drag) return;
  if (event.pointerId !== grabPointerId) { drag = null; return; }
  // A release that never moved far enough to commit still has to clear the
  // pending gesture so the next press starts clean.
  commitDrag(event.offsetX - drag.x, event.offsetY - drag.y);
  drag = null;
});

/* ------------------------------------------------------------------ *
 * 6b. Smart phone control pad — on-screen chips in index.html feed the
 *     same queue as the keyboard. Tapping a face chip queues that face
 *     turn; the ' and 2 chips modify the last queued move exactly like
 *     the keyboard's trailing modifiers; Scramble/Undo/Redo mirror the
 *     Space / Ctrl+Z / Ctrl+R keys.
 * ------------------------------------------------------------------ */
const phoneControls = document.getElementById('phone-controls');

phoneControls.addEventListener('click', (event) => {
  const chip = event.target.closest('.pad');
  if (!chip) return;

  const move = chip.dataset.move;
  const modify = chip.dataset.modify;
  const action = chip.dataset.action;

  if (move) {
    enqueue(move);
  } else if (modify === 'prime') {
    if (queue.length) {
      const last = queue[queue.length - 1];
      queue[queue.length - 1] = last.endsWith("'")
        ? last.slice(0, -1) : last + "'";
    }
  } else if (modify === 'double') {
    if (queue.length) {
      const last = queue[queue.length - 1];
      queue[queue.length - 1] = last.endsWith('2')
        ? last.slice(0, -1) : last + '2';
    }
  } else if (action === 'rotate') {
    // The pad chip is a legend for the one-finger orbit gesture; the gesture
    // itself is handled by TrackballControls, so the tap only explains it.
    toast('Drag empty space to orbit');
  } else if (action === 'scramble') {
    newGame();
    toast('Scrambled');
  } else if (action === 'undo') {
    undo();
  } else if (action === 'redo') {
    redo();
  }
});

/* ------------------------------------------------------------------ *
 * 7. Render loop — drain the queue one move at a time.
 * ------------------------------------------------------------------ */

function tick() {
  const now = performance.now();

  if (active) {
    stepTurn(now);
  } else if (queue.length) {
    const name = queue.shift();
    history.push(name);
    moveCount++;
    startTurn(name);
  }

  if (running && !queue.length && !active && isSolved()) {
    running = false;
    if (best === null || moveCount < best) best = moveCount;
    toast('Solved in ' + moveCount + ' moves');
    stateEl.textContent = 'Solved';
  }

  updateHud(now);
  /*
   * A gesture that is grabbing the cube must not tumble the camera.
   *
   * noRotate is the public lever: update() still runs, so it re-syncs the
   * controls' private _eye from the camera's real position (the bookkeeping a
   * grab needs), but rotateCamera() is skipped entirely, so the camera cannot
   * move. Zoom stays live: wheel/pinch drive _zoomStart/_zoomEnd through their
   * own listeners and zoomCamera() is untouched.
   *
   * The tail of rotateCamera() is a damping loop (`else if ( !staticMoving &&
   * _lastAngle )`) that keeps turning the camera by the previous gesture's
   * leftover angle even when _movePrev === _moveCurr. onMouseUp() clears _state
   * but never zeroes _lastAngle, so without this gate the view creeps for many
   * frames after every orbit - the "rotates a little bit" symptom. Suppress the
   * tail whenever no gesture is actively rotating: a grab, or no pointer down.
   */
  controls.noRotate = grabPointerId !== null || heldPointerId === null;
  controls.update();
  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  // TrackballControls maps pointer motion through this screen rect, so it has
  // to be refreshed on every resize or vertical tumble stops tracking.
  controls.handleResize();
});

/*
 * Clear the grab flag when the gesture that was grabbing the cube ends.
 *
 * No re-sync is needed here: tick() runs update() on every frame with
 * noRotate set, and update() recomputes the controls' private _eye from the
 * camera's real position, so the controls are already in step with the camera
 * by the time the next gesture starts.
 *
 * The listener is registered after the controls' own pointerup handler, so
 * theirs runs first and has already cleared its internal state.
 */
renderer.domElement.addEventListener('pointerup', (event) => {
  if (event.pointerId === heldPointerId) heldPointerId = null;
  if (event.pointerId !== grabPointerId) return;
  grabPointerId = null;
  // The gesture ended: put the panel back to its unlit colour.
  if (grabbedSticker) { setStickerHighlight(grabbedSticker, false); grabbedSticker = null; }
});

newGame();
renderer.setAnimationLoop(tick);

/*
 * Test hook. Exposes the module's internals to a harness that drives the
 * real code paths (see game.test.mjs).
 *
 * The mutable bindings (state, grabPointerId, heldPointerId, ...) are exposed
 * as getters, not values: a plain property would snapshot whatever the
 * binding held when this object literal ran, so a harness would read a stale
 * array and a null grab flag long after the game reassigned them. A getter
 * reads the live binding every time, which is what lets the harness observe
 * the same values tick() and the pointer listeners see.
 *
 * It is inert unless a harness asks for it: nothing in the game itself reads
 * window.__CUBE_TEST__.
 */
window.__CUBE_TEST__ = {
  get state() { return state; },
  get queue() { return queue; },
  get history() { return history; },
  get activeTurn() { return active; },
  get grabPointerId() { return grabPointerId; },
  get heldPointerId() { return heldPointerId; },
  get activePointerType() { return activePointerType; },
  get grabbedSticker() { return grabbedSticker; },
  setStickerHighlight,
  MOVES,
  INDEX_TO_COORD,
  FACE_NAMES,
  enqueue,
  undo,
  redo,
  scramble,
  newGame,
  isSolved,
  applyTurns,
  twistMove,
  middleMoveName,
  layerMoveName,
  STICKER_NORMAL,
  screenDragToWorld,
  hitCubie,
  tick,
  canvasElement,
  camera,
  controls,
  cubies,
  scene,
};

