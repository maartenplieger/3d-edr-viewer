// Ray-marched volume rendering of a scalar field stored in a 3D texture.
import * as THREE from 'three';

// Float → half float bits, with the tables of three.js's DataUtils.toHalfFloat inlined: called for every value of
// the volume (millions per time), where its range check and call cost more than the conversion itself
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const baseTable = new Uint32Array(512), shiftTable = new Uint32Array(512);
for (let i = 0; i < 256; ++i) {
  const e = i - 127;
  let base, shift;
  if (e < -27) { base = 0x0000; shift = 24; } // too small: zero
  else if (e < -14) { base = 0x0400 >> (-e - 14); shift = -e - 1; } // subnormal
  else if (e <= 15) { base = (e + 15) << 10; shift = 13; } // normal
  else if (e < 128) { base = 0x7c00; shift = 24; } // too large: infinity
  else { base = 0x7c00; shift = 13; } // infinity and NaN
  baseTable[i] = base; baseTable[i | 0x100] = base | 0x8000;
  shiftTable[i] = shift; shiftTable[i | 0x100] = shift;
}
function half(v) {
  f32[0] = v;
  const f = u32[0], e = (f >> 23) & 0x1ff;
  return baseTable[e] + ((f & 0x007fffff) >> shiftTable[e]);
}

// Texel pair (value × mask, mask): linear filtering then averages only valid neighbours,
// recovered in the shader as r / g.
const HALF_ONE = half(1);
function put(out, i, v) {
  if (v === v) {
    out[2 * i] = half(v);
    out[2 * i + 1] = HALF_ONE;
  } else {
    out[2 * i] = out[2 * i + 1] = 0; // half 0
  }
}

// The lowest and highest value around every block of texels, so the shader can jump over the parts of the volume
// where nothing is drawn (most of it, for a jet stream filled above a threshold), instead of sampling every texel
// along the ray. A block is 8 × 8 texels and 2 to 8 levels; its range covers the block and the blocks next to it,
// so from any point in a block everything within block size - 1 texels along each axis is within that range.
// Stored as RG half floats (lowest, highest), like the volume itself: the same rounding, so the range holds for
// the values the shader reads. A block without values gets an empty range (lowest above highest).
// For longer jumps there are also the ranges of whole columns of 32 × 32 texels over all levels, again with the
// columns next to them: where nothing is drawn in those, the ray can go 31 texels along x and y whatever its
// height. And the range of the whole volume: when nothing of it is drawn, it is not sampled at all.
const COLUMN = 32; // texels along x and y of a column of the column ranges
const HALF_LIMIT = 65504; // the largest half float
const rangeLayout = (nx, ny, depth) => {
  const block = [8, 8, depth >= 64 ? 8 : depth >= 32 ? 4 : 2];
  return { block, size: [Math.ceil(nx / block[0]), Math.ceil(ny / block[1]), Math.ceil(depth / block[2])] };
};
let columnsOfLayer = null; // { nx, ny, columns }: the block column of every point of a level, kept between times
function blockColumns(nx, ny, block, cnx) {
  if (columnsOfLayer?.nx !== nx || columnsOfLayer.ny !== ny) {
    const columns = new Uint32Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) columns[j * nx + i] = Math.floor(j / block[1]) * cnx + Math.floor(i / block[0]);
    columnsOfLayer = { nx, ny, columns };
  }
  return columnsOfLayer.columns;
}
// Ranges (lowest and highest per cell of a grid of `size`) widened to the cells next to each, one axis after the
// other, and written as half floats into `data`
function widenInto(data, size, lowest, highest) {
  const strides = [1, size[0], size[0] * size[1]], n = lowest.length;
  for (let axis = 0; axis < size.length; axis++) {
    const st = strides[axis], len = size[axis];
    const lo = lowest.slice(), hi = highest.slice();
    for (let c = 0; c < n; c++) {
      const pos = Math.floor(c / st) % len;
      if (pos > 0) { if (lo[c - st] < lowest[c]) lowest[c] = lo[c - st]; if (hi[c - st] > highest[c]) highest[c] = hi[c - st]; }
      if (pos < len - 1) { if (lo[c + st] < lowest[c]) lowest[c] = lo[c + st]; if (hi[c + st] > highest[c]) highest[c] = hi[c + st]; }
    }
  }
  const clampHalf = (v) => half(Math.max(-HALF_LIMIT, Math.min(HALF_LIMIT, v)));
  for (let c = 0; c < n; c++) {
    data[2 * c] = clampHalf(lowest[c]);
    data[2 * c + 1] = clampHalf(highest[c]);
  }
}
// lowest / highest: per block, of its own texels. Fills in the ranges of the columns and of the whole volume, and
// the block ranges themselves.
function finishRange(range, lowest, highest) {
  const [cx, cy, cz] = range.size, [colX, colY] = range.columnSize;
  const perColumn = [COLUMN / range.block[0], COLUMN / range.block[1]]; // blocks per column: whole numbers
  const colLowest = new Float32Array(colX * colY).fill(Infinity), colHighest = new Float32Array(colX * colY).fill(-Infinity);
  for (let k = 0, c = 0; k < cz; k++) {
    for (let j = 0; j < cy; j++) {
      const row = Math.floor(j / perColumn[1]) * colX;
      for (let i = 0; i < cx; i++, c++) {
        const col = row + Math.floor(i / perColumn[0]);
        if (lowest[c] < colLowest[col]) colLowest[col] = lowest[c];
        if (highest[c] > colHighest[col]) colHighest[col] = highest[c];
      }
    }
  }
  range.all = [colLowest.reduce((a, b) => Math.min(a, b), Infinity), colHighest.reduce((a, b) => Math.max(a, b), -Infinity)];
  widenInto(range.columns, range.columnSize, colLowest, colHighest);
  widenInto(range.data, range.size, lowest, highest);
  range.version++;
}

/**
 * Resamples the field onto a grid that is regular in world z, bottom level first, as RG half
 * floats (value, validity). pz holds the world height of every grid point (k = 0 is the top level).
 * The result's data carries the value ranges per block (data.range, see above).
 */
export function resampleVolume(field, nx, ny, nz, pz, zmin, zmax, uniformLevels, reuse = null) {
  const layer = nx * ny;
  const depth = uniformLevels ? nz : Math.min(256, Math.max(96, nz * 2));
  // reuse: the array of a previous result of the same size, written over (e.g. a new time of the same grid)
  const out = reuse?.length === layer * depth * 2 ? reuse : new Uint16Array(layer * depth * 2);
  if (!out.range) {
    const layout = rangeLayout(nx, ny, depth), columnSize = [Math.ceil(nx / COLUMN), Math.ceil(ny / COLUMN)];
    out.range = {
      ...layout,
      data: new Uint16Array(layout.size[0] * layout.size[1] * layout.size[2] * 2),
      columnSize,
      columns: new Uint16Array(columnSize[0] * columnSize[1] * 2),
      all: [Infinity, -Infinity], // lowest and highest value of the whole volume
      version: 0,
    };
  }
  const range = out.range, [cnx, cny, cnz] = range.size, bz = range.block[2];
  const columns = blockColumns(nx, ny, range.block, cnx);
  const lowest = new Float32Array(cnx * cny * cnz).fill(Infinity), highest = new Float32Array(cnx * cny * cnz).fill(-Infinity);
  const note = (c, v) => {
    if (v < lowest[c]) lowest[c] = v;
    if (v > highest[c]) highest[c] = v;
  };
  if (uniformLevels) {
    for (let t = 0; t < nz; t++) {
      const src = (nz - 1 - t) * layer, base = Math.floor(t / bz) * cnx * cny;
      for (let n = 0; n < layer; n++) {
        const v = field[src + n];
        put(out, t * layer + n, v);
        if (v === v) note(base + columns[n], v);
      }
    }
    finishRange(range, lowest, highest);
    return { data: out, depth };
  }
  for (let n = 0; n < layer; n++) {
    const h = (k) => pz[k * layer + n];
    let k = nz - 1;
    for (let t = 0; t < depth; t++) {
      const z = zmin + ((zmax - zmin) * t) / (depth - 1);
      let v = NaN;
      if (z >= h(nz - 1) && z <= h(0)) {
        while (k > 0 && h(k - 1) < z) k--;
        if (k === 0) v = field[n];
        else {
          const lo = field[k * layer + n], hi = field[(k - 1) * layer + n];
          const f = (z - h(k)) / Math.max(h(k - 1) - h(k), 1e-9);
          v = lo + (hi - lo) * f;
        }
      }
      put(out, t * layer + n, v);
      if (v === v) note(Math.floor(t / bz) * cnx * cny + columns[n], v);
    }
  }
  finishRange(range, lowest, highest);
  return { data: out, depth };
}

// The colour of sunlight after its way through the air, for the shaders of the realistic light: by the sine of the
// sun's elevation. The way is 1 air mass straight up and 40 at the horizon (Rozenberg's formula); blue is scattered
// out of it most, so the low sun is orange and red.
export const SUN_TINT_GLSL = /* glsl */ `
  vec3 sunTint(float s) {
    return exp(-vec3(0.05, 0.10, 0.22) / (s + 0.025 * exp(-11.0 * s)));
  }`;
export function sunTint(s) {
  const airMass = 1 / (s + 0.025 * Math.exp(-11 * s));
  return [0.05, 0.10, 0.22].map((tau) => Math.exp(-tau * airMass));
}

export function createVolumeMaterial(shared) {
  const uniforms = {
    ...shared, // cmap, vmin, vmax, isoValues, isoColors shared with the slice material
    vol: { value: null },
    vol2: { value: null }, // the next time, blended in by blend (0 … 1): in-between frames on the GPU
    blend: { value: 0 },
    // Moving with the wind between the two times: the winds of vol and vol2 as small textures (how far the air moves
    // per hour along x and y, in parts of the data's width and depth), and the hours between the two (0 = off:
    // only blended). In between, vol is read where the air came from and vol2 where it goes to.
    vel: { value: null },
    vel2: { value: null },
    advect: { value: 0 },
    // 1: between two times the opacity and colour of each time's own value are mixed, instead of those of the mixed
    // value. Drawn above a threshold, the mix of two different shapes is smaller than either (it shrinks half way
    // and grows again); mixed this way each keeps its outline, and fades out or in.
    dissolve: { value: 0 },
    texSize: { value: new THREE.Vector3(1, 1, 1) },
    // The value ranges per block of vol and vol2 (resampleVolume), set from the textures in updateVolumeCamera
    occ: { value: null },
    occ2: { value: null },
    occScale: { value: new THREE.Vector3(1, 1, 1) }, // texel position → texture coordinate of its block
    occReach: { value: new THREE.Vector3(0, 0, 0) }, // texels along x, y and z that a block's range holds for
    occCol: { value: null }, // the same for whole columns, over all levels
    occCol2: { value: null },
    occColScale: { value: new THREE.Vector2(1, 1) },
    occAll: { value: new THREE.Vector2(0, 0) }, // lowest and highest value of the whole volume (of both while blending)
    cameraLocal: { value: new THREE.Vector3() },
    // With the camera inside the box (inside 1) the far side of the box is what is drawn, and its depth would be
    // what the pixel is tested with against the rest of the scene. On the globe that far side lies hundreds of km
    // below the Earth's surface under the camera (the box is around the curved data), so every cloud with the
    // ground behind it would be dropped; flat, it lies a hair above the ground, which the depth cannot tell at a
    // distance. So the pixel gets the depth of where its ray ends: leaving the data or reaching the ground, a
    // little before it. projZ: the two numbers of the camera's projection that give a depth from a view distance.
    inside: { value: 0 },
    projZ: { value: new THREE.Vector2(-1, -1) },
    style: { value: 2 },
    isoCount: { value: 0 },
    width: { value: 1.5 },
    density: { value: 1 },
    steps: { value: 320 },
    useCmap: { value: 0 },
    cmin: { value: 0 }, // colour-map range of the volume
    cmax: { value: 1 },
    localToView: { value: new THREE.Matrix4() },
    lightDir: { value: new THREE.Vector3(-0.4, -0.6, 1.0).normalize() }, // in box space; the sun sets it
    // Realistic light (define REAL_LIGHT, for clouds): the direction to the sun in the scene, the height in km of
    // the bottom of the texture and of its whole depth, and how light the night is (1, more with the moon up)
    sunScene: { value: new THREE.Vector3(0, 0, 1) },
    lightKm: { value: new THREE.Vector2(0, 10) },
    nightLight: { value: 1 },
    // Globe projection (define GLOBE): the box is the bounding box of the curved data; every sample is turned back
    // from the globe to the flat scene, and from there to texture coordinates. See globe.js.
    gBoxMin: { value: new THREE.Vector3() },
    gBoxSize: { value: new THREE.Vector3(1, 1, 1) },
    gFx: { value: new THREE.Vector3(1, 0, 0) },
    gFy: { value: new THREE.Vector3(0, 1, 0) },
    gUp: { value: new THREE.Vector3(0, 0, 1) },
    gR: { value: 6371 },
    gVscale: { value: 1 },
    gGrid0: { value: new THREE.Vector2() }, // grid coordinates of the scene origin (lon0, lat0)
    gK: { value: new THREE.Vector2(1, 1) }, // km per degree (kx, ky)
    gFlat0: { value: new THREE.Vector3() }, // flat scene x, y, z at texture coordinate 0
    gFlatSize: { value: new THREE.Vector3(1, 1, 1) }, // flat scene size of the texture
    gRotated: { value: 0 }, // 1 on a rotated pole grid, 2 on a polar stereographic one
    gPole: { value: new THREE.Vector2() }, // lon_0 and o_lat_p of the rotated pole; lon_0 of a polar stereographic grid
    gStereo: { value: new THREE.Vector3(1, 0, 1) }, // polar stereographic: k, the eccentricity and the sign (stereographic.js)
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    // 0: the depth haze, linear between fogNear and fogFar by the view depth; 1: a visibility (the scene's fog is
    // exponential then): the air's own fading, exp(-fogDensity × distance), by the real distance through the haze
    fogFade: { value: 0 },
    // With fogFade, the haze by the real distance from fogEye (world): the part along fogUp divided by fogStretch,
    // as heights in the scene are stretched (a cloud 1 km up is 1 km away, not 5 km at 5 scene units per km), and
    // only the part of the way in the haze, the layer from the ground up to fogTop km (high clouds show above it,
    // and from above it you look down through it); fogEyeH: the eyes above the ground in km
    fogTop: { value: 1.5 },
    fogEyeH: { value: 0 },
    fogGround: { value: 6371 }, // on the globe: the radius of the ground (scene units), heights count from there
    fogEye: { value: new THREE.Vector3() },
    fogUp: { value: new THREE.Vector3(0, 0, 1) },
    fogStretch: { value: 1 },
    localToWorld: { value: new THREE.Matrix4() },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    fog: true,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
    vertexShader: /* glsl */ `
      uniform vec3 cameraLocal;
      varying vec3 vOrigin;
      varying vec3 vDirection;
      void main() {
        vOrigin = cameraLocal;
        vDirection = position - cameraLocal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      precision highp sampler3D;
      uniform sampler3D vol, vol2, occ, occ2, vel, vel2;
      uniform float advect, dissolve, inside;
      uniform vec2 projZ;
      // Where to read the two times for the sample at hand (texture coordinates added to its own): see windAt
      vec3 advA = vec3(0.0), advB = vec3(0.0);
      uniform sampler2D occCol, occCol2;
      uniform vec3 occScale, occReach;
      uniform vec2 occColScale, occAll;
      uniform float blend;
      uniform sampler2D cmap;
      uniform vec3 texSize;
      uniform float cmin, cmax, width, density, steps, useCmap, isoCount;
      uniform int style;
      uniform float isoValues[4];
      uniform vec3 isoColors[4];
      uniform mat4 localToView;
      uniform vec3 lightDir;
      #ifdef GLOBE
        uniform vec3 gBoxMin, gBoxSize, gFx, gFy, gUp, gFlat0, gFlatSize;
        uniform vec2 gGrid0, gK, gPole;
        uniform float gR, gVscale, gRotated;
        uniform vec3 gStereo;
        // Cosine and sine of the rotated pole's colatitude (xy) and of its lon_0 (zw): the same for every sample
        // of a ray, so worked out once per pixel (in main)
        vec4 poleTrig;
        // Point in the box (0..1) → texture coordinates, or outside 0..1 when the point is not in the data. Called
        // for every sample, so with as few trigonometric functions as it takes: two.
        vec3 globeToTex(vec3 p) {
          vec3 w = gBoxMin + p * gBoxSize; // globe scene point
          vec3 e = w.x * gFx + w.y * gFy + (w.z + gR) * gUp; // Earth-fixed, km
          float r = length(e);
          vec3 u = e / r; // (cos lat cos lon, cos lat sin lon, sin lat)
          vec2 g;
          if (gRotated > 1.5) {
            // lon/lat → polar stereographic x, y (in the grid's unit), as stereographic.js toRot, from the direction
            // itself: with s the sine of the latitude (towards the grid's pole), tan(45° − lat/2) is cos lat / (1 + s),
            // and cos lat times the cosine and sine of lon − lon_0 are u turned by lon_0. The far hemisphere runs
            // off to infinity: held at 60° beyond the equator, as there
            float s = max(gStereo.z * u.z, -0.866);
            float cx = u.x * poleTrig.z + u.y * poleTrig.w, cy = u.y * poleTrig.z - u.x * poleTrig.w;
            float e = gStereo.y;
            float scale = gStereo.x / ((1.0 + s) * pow((1.0 - e * s) / (1.0 + e * s), 0.5 * e));
            vec3 flatPoint = vec3((vec2(cy, -gStereo.z * cx) * scale - gGrid0) * gK, (r - gR) / gVscale);
            return (flatPoint - gFlat0) / gFlatSize;
          } else if (gRotated > 0.5) {
            // lon/lat → rotated lon/lat, as rotpole.js toRot, from the direction itself instead of its angles:
            // cos lat cos(lon - lon_0) and cos lat sin(lon - lon_0) are u turned by lon_0
            float cx = u.x * poleTrig.z + u.y * poleTrig.w, cy = u.y * poleTrig.z - u.x * poleTrig.w;
            float y = asin(clamp(poleTrig.x * u.z - poleTrig.y * cx, -1.0, 1.0));
            float x = atan(cy, poleTrig.x * cx + poleTrig.y * u.z);
            g = degrees(vec2(x, y));
          } else {
            g = degrees(vec2(atan(u.y, u.x), asin(clamp(u.z, -1.0, 1.0))));
          }
          g.x = gGrid0.x + mod(g.x - gGrid0.x + 180.0, 360.0) - 180.0; // around the data's centre (e.g. 0…360° data)
          vec3 flatPoint = vec3((g - gGrid0) * gK, (r - gR) / gVscale);
          return (flatPoint - gFlat0) / gFlatSize;
        }
      #endif
      varying vec3 vOrigin;
      varying vec3 vDirection;
      #ifdef REAL_LIGHT
        uniform vec3 sunScene;
        uniform vec2 lightKm;
        uniform float nightLight;
        ${SUN_TINT_GLSL}
        // A cloud in the light of the sun and the sky. albedo: its own colour; grad: towards more cloud, so away
        // from it is where its surface faces; sunL: the direction to the sun in the directions of the data (east,
        // north, up); sunUp: the sine of the sun's elevation there; km: the height.
        // From up there the horizon lies lower (by the angle √(2h/R)), so a cloud is still in the sun after it set
        // on the ground, in light that came a long way through the air: red, and from below. The sky adds its own
        // light: blue-grey by day, dim and blue in the twilight, next to nothing at night.
        vec3 cloudLight(vec3 albedo, vec3 grad, vec3 sunL, float sunUp, float km) {
          float se = sunUp + sqrt(max(km, 0.0) / 3185.5);
          vec3 sunC = sunTint(max(se, 0.0)) * smoothstep(-0.015, 0.035, se);
          sunC /= 0.35 + 0.65 * max(sunC.r, 0.001); // the eye gets used to the dim red light of a low sun
          float len = length(grad);
          float facing = len > 1e-4 ? dot(-grad / len, normalize(sunL)) : 0.0;
          vec3 sky = mix(vec3(0.030, 0.036, 0.052) * nightLight,
            mix(vec3(0.16, 0.20, 0.33), vec3(0.42, 0.47, 0.56), smoothstep(-0.05, 0.3, sunUp)), smoothstep(-0.3, -0.03, sunUp));
          return albedo * (sky + sunC * (0.55 + 0.45 * facing));
        }
      #endif
      #ifdef USE_FOG
        uniform vec3 fogColor;
        uniform float fogNear, fogFar, fogDensity, fogFade, fogStretch, fogTop, fogEyeH, fogGround;
        uniform vec3 fogEye, fogUp;
        uniform mat4 localToWorld;
        // The haze distance of a box position: its view depth, or with fogFade its real distance (see fogStretch)
        float hazeDistance(vec3 boxPos) {
          if (fogFade < 0.5) return -(localToView * vec4(boxPos, 1.0)).z;
          #ifdef GLOBE
            // On the globe heights are above the sphere (the vertical turns with the distance), the distance over
            // the map is the one along the sphere
            vec3 centre = vec3(0.0, 0.0, -gR);
            vec3 ps = (localToWorld * vec4(boxPos, 1.0)).xyz - centre, pe = fogEye - centre;
            float up = (length(ps) - fogGround) / fogStretch - fogEyeH; // km above the eyes, real
            float d = length(vec2(length(normalize(ps) - normalize(pe)) * gR, up));
          #else
            vec3 w = (localToWorld * vec4(boxPos, 1.0)).xyz - fogEye;
            float up = dot(w, fogUp) / fogStretch; // km above the eyes, real
            float d = length(vec2(length(w - dot(w, fogUp) * fogUp), up));
          #endif
          // The part of the straight way that is in the layer of haze, between the heights of the eyes and the sample
          float h1 = fogEyeH + up;
          float inside = max(min(max(fogEyeH, h1), fogTop) - max(min(fogEyeH, h1), 0.0), 0.0);
          return abs(up) > 1e-4 ? d * inside / abs(up) : (fogEyeH < fogTop ? d : 0.0);
        }
      #endif

      #ifdef GLOBE
        // Where the ray (box coordinates o + d t) is inside the shell of the data around the Earth: from entering
        // the sphere at the data's top to leaving it, or to hitting the sphere at its bottom (the ground). Large
        // data (up to the whole Earth) is a thin shell in a big box: only this part is sampled.
        vec2 hitShell(vec3 o, vec3 d) {
          vec3 c = vec3(0.0, 0.0, -gR);
          vec3 so = gBoxMin + (o + 0.5) * gBoxSize - c, sv = d * gBoxSize; // scene, relative to the centre
          float a = dot(sv, sv), b = dot(so, sv);
          float rOut = gR + (gFlat0.z + gFlatSize.z) * gVscale, rIn = gR + gFlat0.z * gVscale;
          float qo = b * b - a * (dot(so, so) - rOut * rOut);
          if (qo <= 0.0) return vec2(1.0, -1.0); // misses the shell
          float so1 = (-b - sqrt(qo)) / a, so2 = (-b + sqrt(qo)) / a;
          float qi = b * b - a * (dot(so, so) - rIn * rIn);
          if (qi > 0.0) {
            float si1 = (-b - sqrt(qi)) / a;
            if (si1 > 0.0) so2 = min(so2, si1); // stops at the ground
          }
          return vec2(so1, so2);
        }
      #endif
      vec2 hitBox(vec3 o, vec3 d) {
        vec3 inv = 1.0 / d;
        vec3 t0 = (vec3(-0.5) - o) * inv, t1 = (vec3(0.5) - o) * inv;
        vec3 tmin = min(t0, t1), tmax = max(t0, t1);
        return vec2(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));
      }
      // Value at p (averaged over valid neighbours only); valid receives the validity weight. What was read of the
      // two times is kept (readA, readB), for transferAt of the same sample.
      vec2 readA = vec2(0.0), readB = vec2(0.0);
      float sampleVol(vec3 p, out float valid) {
        vec3 tc = (p * (texSize - 1.0) + 0.5) / texSize;
        vec2 s = texture(vol, tc + advA).rg;
        readA = s;
        // Between two times: both (value × validity, validity) pairs mixed, so where only one has data that one counts
        if (blend > 0.0) {
          readB = texture(vol2, tc + advB).rg;
          s = mix(s, readB, blend);
        }
        valid = s.g;
        return s.r / max(s.g, 1e-4);
      }
      float sampleVol(vec3 p) {
        float valid;
        return sampleVol(p, valid);
      }
      vec3 cmapColor(float v) {
        return texture(cmap, vec2(clamp((v - cmin) / max(cmax - cmin, 1e-6), 0.0, 1.0), 0.5)).rgb;
      }
      // Opacity (0..1) and colour of the transfer function at value v.
      float transfer(float v, out vec3 col) {
        float a = 0.0;
        col = isoColors[0];
        if (style == 2) {
          for (int k = 0; k < 4; k++) {
            if (float(k) >= isoCount) break;
            float x = (v - isoValues[k]) / max(width, 1e-3);
            float w = exp(-x * x);
            if (w > a) { a = w; col = isoColors[k]; }
          }
        } else if (isoCount > 0.0) {
          float s = style == 0 ? v - isoValues[0] : isoValues[0] - v;
          a = smoothstep(-0.5 * width, 0.5 * width, s);
        }
        if (useCmap > 0.5) col = cmapColor(v);
        return a;
      }
      // No value between lowest and highest (r.x, r.y) is drawn by the transfer function (opacity above 0.004, as
      // main tests)
      bool nothingIn(vec2 r) {
        if (isoCount < 0.5) return true;
        float margin = 1e-3 * (1.0 + abs(isoValues[0])); // for rounding
        if (style == 0) return r.y < isoValues[0] - 0.5 * width - margin;
        if (style == 1) return r.x > isoValues[0] + 0.5 * width + margin;
        float reach = 2.36 * max(width, 1e-3) + margin; // exp(-x²) > 0.004 within 2.35 widths
        for (int k = 0; k < 4; k++) {
          if (float(k) >= isoCount) break;
          if (isoValues[k] > r.x - reach && isoValues[k] < r.y + reach) return false;
        }
        return true;
      }
      // Nothing is drawn anywhere near p: within occReach texels along every axis, by the value range around p's
      // block. Between two times the value is between theirs.
      bool nothingNear(vec3 p) {
        vec3 oc = ((p + advA) * (texSize - 1.0) + 0.5) * occScale;
        vec2 r = texture(occ, oc).rg; // lowest, highest
        if (blend > 0.0) {
          vec2 r2 = texture(occ2, ((p + advB) * (texSize - 1.0) + 0.5) * occScale).rg;
          r = vec2(min(r.x, r2.x), max(r.y, r2.y));
        }
        return nothingIn(r);
      }
      // The same for whole columns: nothing is drawn within COLUMN_REACH texels along x and y, at any height
      const float COLUMN_REACH = 31.0;
      bool nothingInColumns(vec3 p) {
        vec2 oc = ((p.xy + advA.xy) * (texSize.xy - 1.0) + 0.5) * occColScale;
        vec2 r = texture(occCol, oc).rg;
        if (blend > 0.0) {
          vec2 r2 = texture(occCol2, ((p.xy + advB.xy) * (texSize.xy - 1.0) + 0.5) * occColScale).rg;
          r = vec2(min(r.x, r2.x), max(r.y, r2.y));
        }
        return nothingIn(r);
      }

      // Moving with the wind between two times: the first time is read where the air at p came from since then, the
      // second where it will have gone to by then, each by its own wind there. Called for every sample, before
      // anything is read at p.
      void windAt(vec3 p) {
        if (advect == 0.0 || blend <= 0.0) return;
        vec3 tc = (p * (texSize - 1.0) + 0.5) / texSize;
        advA = vec3(-texture(vel, tc).rg * (advect * blend), 0.0);
        advB = vec3(texture(vel2, tc).rg * (advect * (1.0 - blend)), 0.0);
      }

      // Opacity and colour at p, where the value is v: of v, or with dissolve between two times those of each
      // time's own value, mixed. Right after sampleVol(p, …): it uses what that read.
      float transferAt(vec3 p, float v, out vec3 col) {
        if (dissolve < 0.5 || blend <= 0.0) return transfer(v, col);
        vec2 sa = readA, sb = readB;
        vec3 ca = isoColors[0], cb = isoColors[0];
        float wa = sa.g > 0.5 ? transfer(sa.r / sa.g, ca) * (1.0 - blend) : 0.0;
        float wb = sb.g > 0.5 ? transfer(sb.r / sb.g, cb) * blend : 0.0;
        col = wa + wb > 0.0 ? (ca * wa + cb * wb) / (wa + wb) : ca;
        return wa + wb;
      }

      void main() {
        vec3 d = normalize(vDirection);
        vec2 b = hitBox(vOrigin, d);
        #ifdef GLOBE
          vec2 sh = hitShell(vOrigin, d);
          b = vec2(max(b.x, sh.x), min(b.y, sh.y));
        #endif
        if (b.x > b.y) discard;
        if (nothingIn(occAll)) discard; // nothing of the whole volume is drawn, e.g. a threshold above its highest value
        b.x = max(b.x, 0.0);
        // The depth this pixel is tested with (see inside): of the end of its ray, half a percent before it
        if (inside > 0.5) {
          float zView = (localToView * vec4(vOrigin + d * (b.y * 0.995), 1.0)).z;
          gl_FragDepth = clamp(0.5 * (projZ.x * zView + projZ.y) / (-zView) + 0.5, 0.0, 1.0);
        } else {
          gl_FragDepth = gl_FragCoord.z;
        }
        #ifdef GLOBE
          float poleColat = radians(90.0 - gPole.y), poleLon = radians(gPole.x);
          poleTrig = vec4(cos(poleColat), sin(poleColat), cos(poleLon), sin(poleLon));
          // Adaptive: about one texel of the data per step (see below), between Quality steps over the part in
          // the shell (the finest) and 12 (the coarsest)
          float dtMin = (b.y - b.x) / steps, dtMax = (b.y - b.x) / 12.0;
          float dt = dtMin * 4.0;
          float lastStep = dt; // the step that led to the sample at hand: dt, or a jump over a part with nothing to draw
          // A straight ray bends away from the levels: over a length L by L² / 2R. A jump is kept so short that
          // this stays within half a level
          float jumpMax = sqrt(gR * gFlatSize.z * gVscale / texSize.z) / length(d * gBoxSize);
        #else
          float dt = 1.7320508 / steps;
          // Where nothing is drawn near a sample, this many steps are taken at once: as many as stay within the
          // texels the block's value range holds for. Whole steps, so the samples are where they would be anyway.
          vec3 texelsPerStep = max(abs(d) * (texSize - 1.0) * dt, vec3(1e-6));
          vec3 jumpLimit = occReach / texelsPerStep;
          float jumpSteps = max(1.0, floor(min(jumpLimit.x, min(jumpLimit.y, jumpLimit.z))));
          float columnSteps = max(1.0, floor(COLUMN_REACH / max(texelsPerStep.x, texelsPerStep.y)));
        #endif
        float t = b.x + dt * fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        #ifdef GLOBE
          // Opacity per step by the step's length in the data (texture) space, as in the flat view: the same look
          // whatever the size of the box around the curved data
          vec3 prevTex = globeToTex(vOrigin + d * (t - dt) + 0.5);
        #endif
        vec3 light = normalize(lightDir);
        vec3 g = 1.0 / texSize;
        vec4 acc = vec4(0.0);
        for (int n = 0; n < 2048; n++) {
          if (t > b.y) break;
          vec3 p = vOrigin + d * t + 0.5;
          #ifdef GLOBE
            vec3 pb = p; // the box position, for the haze depth
            p = globeToTex(pb);
            windAt(p);
            vec3 stepTex = p - prevTex;
            float stepLen = min(length(stepTex), 0.1); // capped: across the date line the texture x jumps
            prevTex = p;
            // The next step about one texel long in the data: fine where the ray crosses the data's cells or levels
            // quickly, long where it runs along them
            float texels = length(stepTex * texSize);
            if (texels < 50.0) dt = clamp(lastStep / max(texels, 1e-3), dtMin, dtMax);
            // Texels the ray goes along x, y and z per unit of t, by its last step (0.8 below: it turns a little in
            // the data on the globe)
            vec3 texelRate = max(abs(stepTex) * texSize, vec3(1e-6)) / lastStep;
            vec3 beside = max(max(-p, p - 1.0), 0.0) * texSize; // texels outside the data, per axis
            if (beside.x + beside.y + beside.z > 0.0) {
              // Beside the data (the shell goes all around, the data does not): as far as the ray stays beside it
              // along one of the axes, up to 64 texels
              float jump = dt;
              if (texels < 50.0) {
                vec3 away = min(beside, vec3(64.0)) / texelRate;
                jump = max(dt, 0.8 * max(away.x, max(away.y, away.z)));
              }
              t += jump;
              lastStep = jump;
              continue;
            }
            if (texels < 50.0) {
              float jump = 0.0;
              if (nothingInColumns(p)) {
                // As far as the ray stays within the columns around, at any height
                jump = 0.8 * COLUMN_REACH / max(texelRate.x, texelRate.y);
              } else if (nothingNear(p)) {
                // As far as it stays within the texels the block's value range holds for
                vec3 jumpLimit = occReach / texelRate;
                jump = min(0.8 * min(jumpLimit.x, min(jumpLimit.y, jumpLimit.z)), jumpMax);
              }
              if (jump > 0.0) {
                jump = max(dt, jump);
                t += jump;
                lastStep = jump;
                continue;
              }
            }
          #else
            windAt(p);
            if (columnSteps > 1.5 && nothingInColumns(p)) { t += dt * columnSteps; continue; }
            if (jumpSteps > 1.5 && nothingNear(p)) { t += dt * jumpSteps; continue; }
          #endif
          float valid;
          float v = sampleVol(p, valid);
          if (valid > 0.5) {
            vec3 col;
            float a = transferAt(p, v, col);
            if (a > 0.004) {
              // Forward differences: three samples instead of six, for the shading only
              vec3 grad = vec3(sampleVol(p + vec3(g.x, 0, 0)), sampleVol(p + vec3(0, g.y, 0)), sampleVol(p + vec3(0, 0, g.z))) - v;
              #ifndef REAL_LIGHT
                float shade = length(grad) > 1e-4 ? 0.45 + 0.55 * abs(dot(normalize(grad), light)) : 0.8;
              #endif
              #ifdef GLOBE
                float alpha = 1.0 - exp(-a * density * 12.0 * stepLen);
              #else
                float alpha = 1.0 - exp(-a * density * 12.0 * dt);
              #endif
              #ifdef REAL_LIGHT
                #ifdef GLOBE
                  // The sun as seen from the sample: up is away from the centre of the Earth, east across the axis
                  vec3 upL = gBoxMin + pb * gBoxSize;
                  upL = normalize(vec3(upL.xy, upL.z + gR));
                  vec3 eastL = normalize(cross(vec3(gFx.z, gFy.z, gUp.z), upL));
                  float sunUp = dot(sunScene, upL);
                  col = cloudLight(col, grad, vec3(dot(sunScene, eastL), dot(sunScene, cross(upL, eastL)), sunUp), sunUp, lightKm.x + p.z * lightKm.y);
                #else
                  col = cloudLight(col, grad, sunScene, sunScene.z, lightKm.x + p.z * lightKm.y);
                #endif
              #else
                col *= shade;
              #endif
              #ifdef USE_FOG
                // Depth haze per sample, at that sample's own view depth.
                #ifdef GLOBE
                  float depth = hazeDistance(pb - 0.5);
                #else
                  float depth = hazeDistance(p - 0.5);
                #endif
                float hazed = fogFade > 0.5 ? 1.0 - exp(-fogDensity * depth) : smoothstep(fogNear, fogFar, depth);
                col = mix(col, pow(fogColor, vec3(1.0 / 2.2)), hazed);
              #endif
              acc.rgb += (1.0 - acc.a) * alpha * col;
              acc.a += (1.0 - acc.a) * alpha;
              if (acc.a > 0.97) break;
            }
          }
          t += dt;
          #ifdef GLOBE
            lastStep = dt;
          #endif
        }
        if (acc.a < 0.003) discard;
        gl_FragColor = vec4(acc.rgb / acc.a, acc.a);
      }`,
  });
}

export function createVolumeTexture({ data, depth }, nx, ny) {
  const tex = new THREE.Data3DTexture(data, nx, ny, depth);
  tex.format = THREE.RGFormat;
  tex.type = THREE.HalfFloatType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  // The value ranges per block (see resampleVolume), read by the shader without filtering
  const info = data.range;
  const ranges = new THREE.Data3DTexture(info.data, ...info.size);
  ranges.format = THREE.RGFormat;
  ranges.type = THREE.HalfFloatType;
  ranges.minFilter = ranges.magFilter = THREE.NearestFilter;
  ranges.wrapS = ranges.wrapT = ranges.wrapR = THREE.ClampToEdgeWrapping;
  ranges.unpackAlignment = 1;
  ranges.needsUpdate = true;
  const columns = new THREE.DataTexture(info.columns, ...info.columnSize, THREE.RGFormat, THREE.HalfFloatType);
  columns.minFilter = columns.magFilter = THREE.NearestFilter;
  columns.unpackAlignment = 1;
  columns.needsUpdate = true;
  tex.userData.range = { info, tex: ranges, columns, shown: info.version };
  tex.addEventListener('dispose', () => { ranges.dispose(); columns.dispose(); });
  return tex;
}

// The value ranges of a volume texture for the shader, uploaded again when its data was written over (a new time
// in the same texture)
function rangesOf(tex) {
  const range = tex?.userData.range;
  if (!range) return null;
  if (range.shown !== range.info.version) {
    range.shown = range.info.version;
    range.tex.needsUpdate = range.columns.needsUpdate = true;
  }
  return range;
}

const tmp = new THREE.Vector3();

// Feeds the camera position in box-local coordinates and picks the face side to rasterise:
// front faces from outside the box, back faces from inside.
export function updateVolumeCamera(mesh, camera) {
  mesh.updateWorldMatrix(true, false);
  camera.updateMatrixWorld();
  const u = mesh.material.uniforms;
  const range = rangesOf(u.vol.value), range2 = rangesOf(u.vol2.value) ?? range;
  if (range) {
    const { block, size } = range.info;
    u.occ.value = range.tex;
    u.occ2.value = range2.tex;
    u.occScale.value.set(1 / (block[0] * size[0]), 1 / (block[1] * size[1]), 1 / (block[2] * size[2]));
    u.occReach.value.set(block[0] - 1, block[1] - 1, block[2] - 1);
    u.occCol.value = range.columns;
    u.occCol2.value = range2.columns;
    u.occColScale.value.set(1 / (COLUMN * range.info.columnSize[0]), 1 / (COLUMN * range.info.columnSize[1]));
    const blending = u.blend.value > 0 && range2 !== range;
    u.occAll.value.set(
      blending ? Math.min(range.info.all[0], range2.info.all[0]) : range.info.all[0],
      blending ? Math.max(range.info.all[1], range2.info.all[1]) : range.info.all[1],
    );
  }
  mesh.material.uniforms.localToView.value.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
  const c = mesh.worldToLocal(tmp.copy(camera.position));
  mesh.material.uniforms.cameraLocal.value.copy(c);
  const inside = Math.abs(c.x) < 0.5 && Math.abs(c.y) < 0.5 && Math.abs(c.z) < 0.5;
  u.inside.value = inside ? 1 : 0;
  u.projZ.value.set(camera.projectionMatrix.elements[10], camera.projectionMatrix.elements[14]);
  const side = inside ? THREE.BackSide : THREE.FrontSide;
  if (mesh.material.side !== side) {
    mesh.material.side = side;
    mesh.material.needsUpdate = true;
  }
}

// The wind for the in-between frames (see the vel uniforms): a small texture of two values per point
export function createWindTexture({ data, nx, ny, depth }) {
  const tex = new THREE.Data3DTexture(data, nx, ny, depth);
  tex.format = THREE.RGFormat;
  tex.type = THREE.HalfFloatType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}
