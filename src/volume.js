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

export function createVolumeMaterial(shared) {
  const uniforms = {
    ...shared, // cmap, vmin, vmax, isoValues, isoColors shared with the slice material
    vol: { value: null },
    vol2: { value: null }, // the next time, blended in by blend (0 … 1): in-between frames on the GPU
    blend: { value: 0 },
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
    gRotated: { value: 0 }, // 1 on a rotated pole grid
    gPole: { value: new THREE.Vector2() }, // lon_0 and o_lat_p of the rotated pole
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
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
      uniform sampler3D vol, vol2, occ, occ2;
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
          if (gRotated > 0.5) {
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
      #ifdef USE_FOG
        uniform vec3 fogColor;
        uniform float fogNear, fogFar;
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
      // Value at p (averaged over valid neighbours only); valid receives the validity weight.
      float sampleVol(vec3 p, out float valid) {
        vec3 tc = (p * (texSize - 1.0) + 0.5) / texSize;
        vec2 s = texture(vol, tc).rg;
        // Between two times: both (value × validity, validity) pairs mixed, so where only one has data that one counts
        if (blend > 0.0) s = mix(s, texture(vol2, tc).rg, blend);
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
        vec3 oc = (p * (texSize - 1.0) + 0.5) * occScale;
        vec2 r = texture(occ, oc).rg; // lowest, highest
        if (blend > 0.0) {
          vec2 r2 = texture(occ2, oc).rg;
          r = vec2(min(r.x, r2.x), max(r.y, r2.y));
        }
        return nothingIn(r);
      }
      // The same for whole columns: nothing is drawn within COLUMN_REACH texels along x and y, at any height
      const float COLUMN_REACH = 31.0;
      bool nothingInColumns(vec3 p) {
        vec2 oc = (p.xy * (texSize.xy - 1.0) + 0.5) * occColScale;
        vec2 r = texture(occCol, oc).rg;
        if (blend > 0.0) {
          vec2 r2 = texture(occCol2, oc).rg;
          r = vec2(min(r.x, r2.x), max(r.y, r2.y));
        }
        return nothingIn(r);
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
            if (columnSteps > 1.5 && nothingInColumns(p)) { t += dt * columnSteps; continue; }
            if (jumpSteps > 1.5 && nothingNear(p)) { t += dt * jumpSteps; continue; }
          #endif
          float valid;
          float v = sampleVol(p, valid);
          if (valid > 0.5) {
            vec3 col;
            float a = transfer(v, col);
            if (a > 0.004) {
              // Forward differences: three samples instead of six, for the shading only
              vec3 grad = vec3(sampleVol(p + vec3(g.x, 0, 0)), sampleVol(p + vec3(0, g.y, 0)), sampleVol(p + vec3(0, 0, g.z))) - v;
              float shade = length(grad) > 1e-4 ? 0.45 + 0.55 * abs(dot(normalize(grad), light)) : 0.8;
              #ifdef GLOBE
                float alpha = 1.0 - exp(-a * density * 12.0 * stepLen);
              #else
                float alpha = 1.0 - exp(-a * density * 12.0 * dt);
              #endif
              col *= shade;
              #ifdef USE_FOG
                // Depth haze per sample, at that sample's own view depth.
                #ifdef GLOBE
                  float depth = -(localToView * vec4(pb - 0.5, 1.0)).z;
                #else
                  float depth = -(localToView * vec4(p - 0.5, 1.0)).z;
                #endif
                col = mix(col, pow(fogColor, vec3(1.0 / 2.2)), smoothstep(fogNear, fogFar, depth));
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
  const side = inside ? THREE.BackSide : THREE.FrontSide;
  if (mesh.material.side !== side) {
    mesh.material.side = side;
    mesh.material.needsUpdate = true;
  }
}
