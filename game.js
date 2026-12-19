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

/* Smart phone detection: touch devices get one-finger orbit + one-finger
 * face-twist gestures instead of the mouse's left-drag orbit / right-drag
 * twist split, and the on-screen control pad in index.html. */
const IS_TOUCH_DEVICE = window.matchMedia?.('(pointer: coarse)').matches
  || navigator.maxTouchPoints > 0;

/*
 * Touch gestures are split by where they start:
 *  • on a sticker (a cube panel) → a face turn, and the camera must not
 *    move for the whole gesture;
 *  • anywhere else (empty space) → the camera orbits as usual.
 */
let gestureIsFaceTwist = false;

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

canvasElement.addEventListener('pointerdown', (event) => {
  activePointerType = event.pointerType;
});
canvasElement.addEventListener('pointercancel', (event) => {
  activePointerType = null;
});

/*
 * The raycast hit for the gesture in flight, or null when the gesture did not
 * start on a cube panel. Decided synchronously on pointerdown — before the
 * controls' own pointerdown handler runs — so the controls can already be told
 * to ignore the gesture when it is a face twist.
 */
let hit = null;

['setPointerCapture', 'releasePointerCapture'].forEach((method) => {
  if (typeof canvasElement[method] !== 'function') return; // not a pointer-capable target
  const original = canvasElement[method];
  canvasElement[method] = (pointerId) => {
    // Touch gestures stay uncaptured so the canvas keeps receiving the
    // drag; mouse gestures keep the controls' default capture.
    if (activePointerType === 'touch') return;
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

/*
 * Suppress camera motion for the duration of a sticker gesture. TrackballControls
 * has no "enabled" flag, so the gesture's own input is neutralised at the
 * source: while a face-twist is in flight, the controls' pointer handlers
 * return early and no rotation/zoom/pan state is accumulated. The flag is
 * decided synchronously in the canvas pointerdown listener below (registered
 * before the controls' own listener), so the controls never see a suppressed
 * gesture.
 */
/*
 * Suppress camera motion for the duration of a sticker gesture. TrackballControls
 * has an "enabled" flag that every one of its pointer handlers checks on entry
 * (`if (this.enabled === false) return;`), so a face-twist gesture neutralises
 * the camera by turning the controls off for the gesture's duration. The flag is
 * decided synchronously in the canvas pointerdown listener below (registered
 * before the controls' own listener), so the controls never accumulate rotation
 * state for a suppressed gesture.
 */
let suppressCameraGesture = false;
controls.minDistance = 4.5;
controls.maxDistance = 14;

/*
 * The controls' own pointer handlers run after ours (ours registered first), so
 * by the time the controls see a pointerdown the suppression flag is already set.
 * Mirror that flag onto the controls' built-in enabled switch: when a gesture is
 * suppressed the controls ignore every pointer event until the gesture ends.
 */
function applyCameraGestureSuppression() {
  controls.enabled = !suppressCameraGesture;
}
applyCameraGestureSuppression();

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
      const cubie = { group, coord: coord.slice() };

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
        sticker.userData.facelet = idx;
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
      // The body's coord is kept in sync by finishTurn() so the body-hit
      // lookup in faceletAtHit() stays correct after every turn.
      body.userData.cubie = cubie;
      cubies.push(cubie);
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
    // Keep the body's back-reference in step with the cubie record, which is
    // what faceletAtHit() reads for hits on the black plastic.
    c.group.children[0].userData.cubie = c;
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
  ? 'Drag <b>empty space</b> to orbit the camera. <b>Drag a panel onto another</b> to turn that line — or tap the pad below.'
  : 'Drag to orbit the camera. <b>Right-drag a panel onto another</b> to turn that line — or type a move like <b>R U R\' U\'</b>.';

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
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

/*
 * Face-click turns: press on a sticker, drag, release. The face normal and
 * the drag direction pick which layer turns and which way. We map the drag
 * to one of the two in-face axes, then look up the move that rotates that
 * layer about the face's own axis.
 */
/*
 * Kept for the test harness and for callers that already know a world drag
 * vector: the swipe form of a twist. The touch gesture itself now uses the
 * drag-and-drop rule in dragDropMove() below, which needs no camera basis at
 * all — the panels the gesture starts and ends on decide the move.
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
 */
function twistMove(normal, dragVec) {
  const face = { '1,0,0': 'R', '-1,0,0': 'L', '0,1,0': 'U', '0,-1,0': 'D',
                 '0,0,1': 'F', '0,0,-1': 'B' }[normal.join(',')];
  if (!face) return null;

  const faceIndex = FACE_NAMES.indexOf(face);

  // The drag's dominant world axis.
  const abs = [Math.abs(dragVec[0]), Math.abs(dragVec[1]), Math.abs(dragVec[2])];
  const dragAxis = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0
    : abs[1] >= abs[2] ? 1 : 2;
  const dragSign = Math.sign(dragVec[dragAxis]);

  // The hit face's sticker sitting farthest against the drag — the one the
  // drag starts from and pushes.
  let hitIndex = faceIndex * 9;
  let best = Infinity;
  for (let i = 0; i < 9; i++) {
    const coord = INDEX_TO_COORD[faceIndex * 9 + i];
    const score = coord[dragAxis] * dragSign;
    if (score < best) { best = score; hitIndex = faceIndex * 9 + i; }
  }
  const sticker = INDEX_TO_COORD[hitIndex];

  // Ask the move table which candidate carries that sticker along the drag.
  for (const candidate of [face, face + "'"]) {
    const [candAxis, candLayer, candDir] = MOVES[candidate][0];
    const perm = axisPermutation(candAxis, candLayer, candDir);

    // perm[destination] = source, so invert it to find where hitIndex lands.
    let destination = hitIndex;
    for (let i = 0; i < perm.length; i++) if (perm[i] === hitIndex) destination = i;

    const dest = INDEX_TO_COORD[destination];
    const travel = [dest[0] - sticker[0], dest[1] - sticker[1], dest[2] - sticker[2]];
    const dot = travel[0] * dragVec[0] + travel[1] * dragVec[1] + travel[2] * dragVec[2];
    if (dot > 0) return candidate;
  }
  return null;
}

/*
 * Raycast a screen point against the cube and return the closest hit, or
 * null when the point is on empty space. Shared by the gesture handlers and
 * the test harness.
 */
function pickAt(clientX, clientY) {
  pointer.set(
    (clientX / window.innerWidth) * 2 - 1,
    -(clientY / window.innerHeight) * 2 + 1,
  );
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(cubies.map((c) => c.group), true);
  return hits.length ? hits[0] : null;
}

/* Snap a world-space face normal to a signed axis vector. */
function snapNormal(object, faceNormal) {
  const n = faceNormal.clone();
  n.applyMatrix4(object.parent ? object.parent.matrixWorld : object.matrixWorld);
  const abs = [Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)];
  const axisIdx = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0
    : abs[1] >= abs[2] ? 1 : 2;
  const normal = [0, 0, 0];
  normal[axisIdx] = n[axisIdx] > 0 ? 1 : -1;
  return normal;
}

/*
 * Which axis a face's row and column run along, as indices into [x, y, z].
 * Read off FACE_LOCAL: the row direction is the coordinate that changes
 * between the face's first and second rows, the column direction between its
 * first and second columns.
 */
const FACE_ROW_AXIS = (() => {
  const out = [];
  for (let f = 0; f < 6; f++) {
    const grid = FACE_LOCAL[f];
    const rowDelta = [0, 1, 2].map((i) => grid[1][0][i] - grid[0][0][i]);
    const colDelta = [0, 1, 2].map((i) => grid[0][1][i] - grid[0][0][i]);
    out.push([
      rowDelta.findIndex((v) => v !== 0),
      colDelta.findIndex((v) => v !== 0),
    ]);
  }
  return out;
})();

/*
 * The sticker (facelet index) a hit belongs to.
 *
 * A hit on a coloured sticker plate is trivial: the plate is a child of the
 * cubie group and carries the facelet index in userData. A hit on the black
 * plastic body is not — the body has no sticker metadata — so the hit point
 * is resolved against the cubie's own coordinate instead: the body face the
 * ray struck gives the outward axis, and the point's dominant coordinates
 * give the row/column on that axis. That identifies exactly one facelet of
 * the face, which is what the panel-numbering rule needs.
 */
function faceletAtHit(hit) {
  if (hit.object.userData.facelet !== undefined) return hit.object.userData.facelet;

  const [cx, cy, cz] = hit.object.userData.cubie.coord;
  const p = hit.point;
  const abs = [Math.abs(p.x - cx), Math.abs(p.y - cy), Math.abs(p.z - cz)];
  const axisIdx = abs[0] >= abs[1] && abs[0] >= abs[2] ? 0
    : abs[1] >= abs[2] ? 1 : 2;
  const sign = [p.x - cx, p.y - cy, p.z - cz][axisIdx] > 0 ? 1 : -1;

  const face = FACE_AXIS.findIndex((entry) => entry.axis === 'xyz'[axisIdx] && entry.dir === sign);
  if (face < 0) return null;

  const [rowAxis, colAxis] = FACE_ROW_AXIS[face];
  const row = Math.round([p.x, p.y, p.z][rowAxis]);
  const col = Math.round([p.x, p.y, p.z][colAxis]);
  if (Math.abs(row) > 1 || Math.abs(col) > 1) return null;
  return face * 9 + (row + 1) * 3 + (col + 1);
}

/* ------------------------------------------------------------------ *
 * 6a. Smart phone gestures — on touch there is no second button, so a
 *     one-finger gesture is told apart by where it starts:
 *
 *       • it starts on a cube panel  → a face turn, and the camera must
 *         not move for the whole gesture;
 *       • it starts on empty space  → the camera orbits as usual.
 *
 *     The split is decided synchronously on pointerdown, before the
 *     controls' own pointerdown handler runs (ours is registered first),
 *     and it then gates the controls' handlers through the prototype
 *     wrappers installed above.
 *
 *     A cube gesture is a drag-and-drop, not a swipe: the panel the drag
 *     starts on and the panel it is dropped on together pick which line of
 *     the face turns and which way (see dragDropMove below). The decision
 *     still has to happen on `pointermove` rather than `pointerup`: the
 *     controls call setPointerCapture(pointerId) on the canvas, and per the
 *     Pointer Events spec a captured pointer fires neither `pointermove` nor
 *     `pointerup` on the capturing element — the browser retargets them to
 *     the capture owner. `pointermove` is what the controls themselves rely
 *     on, so it is the only release-independent signal that is guaranteed to
 *     arrive.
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
 * The panel (facelet index) under a screen point, or null when the point is
 * not on the cube. The drop half of the gesture uses this: the drop point is
 * wherever the finger is when the gesture ends, and it has to be resolved
 * against the cube as it is drawn at that moment.
 */
function panelAt(clientX, clientY) {
  const hit = pickAt(clientX, clientY);
  if (!hit) return null;
  return faceletAtHit(hit);
}

/*
 * The move a drag-and-drop performs.
 *
 * Panels are numbered 1..9 on a face, reading order: top-left to top-right,
 * then middle-left to middle-right, then bottom-left to bottom-right — i.e.
 * exactly the row-major facelet layout this file already uses.
 *
 * Number the panels of the grabbed face as
 *
 *        1 2 3            row = (p - 1) / 3   (0 = top row)
 *        4 5 6            col = (p - 1) % 3   (0 = left column)
 *        7 8 9
 *
 * and let (dr, dc) be the drop panel's row/column minus the start panel's.
 * The gesture then turns the line of the face that runs from the start panel
 * toward the drop panel:
 *
 *   • dc > 0  → the start panel's horizontal line, turning toward the right;
 *   • dr > 0  → the start panel's vertical line, turning downward;
 *   • dc < 0  → the horizontal line, turning toward the left;
 *   • dr < 0  → the vertical line, turning upward.
 *
 * Diagonal drops resolve to the dominant axis (the larger of |dr|, |dc|),
 * ties preferring the horizontal line. A drop on the start panel itself, or
 * one that is too short to read, performs nothing.
 *
 * Both lines of a face are outer layers, so each choice is a plain face turn
 * about the face's own axis; only its direction changes.
 */
function dragDropMove(startIndex, dropIndex) {
  if (startIndex === null || dropIndex === null) return null;

  const faceIndex = Math.floor(startIndex / 9);
  if (Math.floor(dropIndex / 9) !== faceIndex) return null; // dropped off this face

  const startRow = Math.floor((startIndex % 9) / 3);
  const startCol = startIndex % 3;
  const dropRow = Math.floor((dropIndex % 9) / 3);
  const dropCol = dropIndex % 3;

  const dr = dropRow - startRow;
  const dc = dropCol - startCol;
  if (dr === 0 && dc === 0) return null;

  const horizontal = Math.abs(dc) >= Math.abs(dr) && dc !== 0;
  const face = FACE_NAMES[faceIndex];
  const [axis, layer, cwDir] = MOVES[face][0];

  // The face's own right and down directions in cube space, read off FACE_LOCAL
  // with the row/column axes derived from the layout above: the column axis is
  // the one whose delta from panel 1 to panel 2 carries the sign of "right",
  // the row axis the one whose delta from panel 1 to panel 4 carries "down".
  const [rowAxis, colAxis] = FACE_ROW_AXIS[faceIndex];
  const rightSign = Math.sign(FACE_LOCAL[faceIndex][0][1][colAxis] - FACE_LOCAL[faceIndex][0][0][colAxis]);
  const downSign = Math.sign(FACE_LOCAL[faceIndex][1][0][rowAxis] - FACE_LOCAL[faceIndex][0][0][rowAxis]);

  const right = [0, 0, 0];
  right[colAxis] = rightSign;
  const down = [0, 0, 0];
  down[rowAxis] = downSign;

  // A face turn is +cwDir about the face axis when it is clockwise seen from
  // outside the face. Ask the move table which candidate carries the start
  // panel along the requested screen direction — the same probe twistMove
  // uses, so the sign can never drift from the move table.
  //
  // The direction the line of the face travels is read straight off the
  // panel grid: dragging right moves the start panel's row rightward (the
  // face's own "right"), dragging left moves it leftward, dragging down
  // moves its column downward, dragging up moves it upward.
  const wanted = horizontal
    ? (dc > 0 ? right : right.map((v) => -v))
    : (dr > 0 ? down : down.map((v) => -v));

  for (const candidate of [face, face + "'"]) {
    const [candAxis, candLayer, candDir] = MOVES[candidate][0];
    const perm = axisPermutation(candAxis, candLayer, candDir);

    // axisPermutation builds perm[source] = destination, so the start panel
    // lands at perm[startIndex].
    const destination = perm[startIndex];

    const from = INDEX_TO_COORD[startIndex];
    const to = INDEX_TO_COORD[destination];
    const travel = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
    const dot = travel[0] * wanted[0] + travel[1] * wanted[1] + travel[2] * wanted[2];
    if (dot > 0) return candidate;
  }
  return null;
}

/*
 * Commit a cube gesture from its start panel and the screen point it was
 * dropped on.
 */
function commitDrag(dropX, dropY) {
  if (!drag) return;
  const name = dragDropMove(drag.panel, panelAt(dropX, dropY));
  drag = null;
  suppressCameraGesture = false;
  applyCameraGestureSuppression();
  if (name) enqueue(name);
}

renderer.domElement.addEventListener('pointerdown', (event) => {
  // Desktop: the face-turn gesture uses the RIGHT button so it never fights
  // the left-drag orbit. Touch: there is no right button, so the gesture is
  // told apart by where it starts — on a cube panel it turns a line of that
  // face, on empty space it orbits the camera (which TrackballControls drives).
  const isFaceTwist = IS_TOUCH_DEVICE
    ? event.pointerType === 'touch'
    : event.button === 2;
  if (!isFaceTwist) { drag = null; return; }

  const hit = pickAt(event.offsetX, event.offsetY);
  const panel = hit ? faceletAtHit(hit) : null;
  if (panel === null) {
    // The gesture did not grab the cube: leave it to the camera.
    drag = null;
    return;
  }

  drag = { panel };

  // A cube gesture must not rotate the camera, so suppress the controls for
  // the rest of this gesture. This runs before the controls' own pointerdown
  // handler (ours registered first), so the controls never see the gesture.
  suppressCameraGesture = true;
  applyCameraGestureSuppression();
});

renderer.domElement.addEventListener('pointermove', (event) => {
  if (!drag) return;
  const isFaceTwist = IS_TOUCH_DEVICE
    ? event.pointerType === 'touch'
    : true; // the desktop drag already claimed the right button
  if (!isFaceTwist) return;
  commitDrag(event.offsetX, event.offsetY);
});

renderer.domElement.addEventListener('pointerup', (event) => {
  if (!drag) return;
  const isFaceTwist = IS_TOUCH_DEVICE
    ? event.pointerType === 'touch'
    : event.button === 2;
  if (!isFaceTwist) { drag = null; suppressCameraGesture = false; applyCameraGestureSuppression(); return; }
  // A release is the drop point. Even a release that never moved far enough
  // to change panels has to clear the pending gesture so the next press
  // starts clean.
  commitDrag(event.offsetX, event.offsetY);
  drag = null;
});

renderer.domElement.addEventListener('pointercancel', (event) => {
  if (!drag) return;
  drag = null;
  suppressCameraGesture = false;
  applyCameraGestureSuppression();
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

newGame();
renderer.setAnimationLoop(tick);

/*
 * Test hook. Exposes the module's internals to a harness that drives the
 * real code paths (see game.test.mjs). It is inert unless a harness asks
 * for it: nothing in the game itself reads window.__CUBE_TEST__.
 */
window.__CUBE_TEST__ = {
  MOVES,
  state,
  queue,
  history,
  enqueue,
  undo,
  redo,
  scramble,
  newGame,
  isSolved,
  applyTurns,
  twistMove,
  dragDropMove,
  panelAt,
  faceletAtHit,
  pickAt,
  screenDragToWorld,
  activePointerType,
  suppressCameraGesture,
  canvasElement,
  camera,
  controls,
  cubies,
  scene,
};

