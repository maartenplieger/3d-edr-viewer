// Fog and mist from the model's own visibility: the visibility at 2 m that a model gives with its near-surface
// fields (HARMONIE: visibility_in_air_hagl, in the collection …hagl beside the model levels in …ml). The model
// diagnoses it from its cloud water and rain, which the model levels offered here do not have; from temperature
// and dew point alone only where the air is saturated follows, not how thick the fog is.
//
// Here: where that field is found, how much of the ground a visibility hides (for the layer on the ground), the
// visibility at a point (for the haze around the camera) and what it is called.

export const FOG_M = 1000; // visibility below it: fog
export const MIST_M = 5000; // and below this: mist

// The collection with the near-surface fields beside one of a model: …/collections/{model}.{kind} → {model}.hagl.
// null for a collection that is not named so.
export function surfaceCollectionUrl(collectionUrl) {
  const m = /^(.*\/collections\/)([^/?#]+)$/.exec((collectionUrl || '').replace(/\/+$/, ''));
  const dot = m ? m[2].lastIndexOf('.') : -1;
  return dot > 0 ? `${m[1]}${m[2].slice(0, dot)}.hagl` : null;
}

// The visibility of a collection (not its lowest of the last hours), named visibility_in_air… or visibility-in-air…
export const visibilityParamOf = (collection) =>
  Object.keys(collection?.parameter_names || {}).find((id) => /^visibility[-_]in[-_]air([-_]hagl)?$/i.test(id)) ?? null;

export const visibilityName = (m) => (m < FOG_M ? 'fog' : m < MIST_M ? 'mist' : 'clear');
export const visibilityText = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`);

// How much of the ground a visibility hides, seen from above, 0…1: thick fog nearly all, mist a veil, nothing from
// 15 km. Between the steps by the logarithm of the visibility.
const HIDES = [[200, 0.95], [1000, 0.8], [5000, 0.35], [10000, 0.12], [15000, 0]];
export function fogOpacity(m) {
  if (!(m === m)) return 0;
  if (m <= HIDES[0][0]) return HIDES[0][1];
  for (let n = 1; n < HIDES.length; n++) {
    const [m1, a1] = HIDES[n], [m0, a0] = HIDES[n - 1];
    if (m <= m1) return a0 + ((a1 - a0) * Math.log(m / m0)) / Math.log(m1 / m0);
  }
  return 0;
}

// How much mist and fog hide where they begin: where the lines around them are drawn on the ground
export const MIST_HIDES = fogOpacity(MIST_M), FOG_HIDES = fogOpacity(FOG_M);

/**
 * A visibility field for drawing and looking up: grid { nx, ny, lons, lats, data } as loadCube gives it (one level),
 * param its visibility in m. → { nx, ny, lons, lats, m: Float32Array (NaN: no data), hides: Uint8Array (0…255) }
 */
export function visibilityField(grid, param) {
  const m = grid.data[param], hides = new Uint8Array(m.length);
  for (let n = 0; n < m.length; n++) hides[n] = Math.round(255 * fogOpacity(m[n]));
  return { nx: grid.nx, ny: grid.ny, lons: grid.lons, lats: grid.lats, m, hides };
}

// The visibility (m) at grid coordinates x, y (as the field's lons and lats are), between its four nearest points by
// their logarithms; NaN outside the field or where it has no data.
export function visibilityAt(field, x, y) {
  const { nx, ny, lons, lats, m } = field;
  const fi = ((x - lons[0]) / (lons[nx - 1] - lons[0])) * (nx - 1), fj = ((y - lats[0]) / (lats[ny - 1] - lats[0])) * (ny - 1);
  if (!(fi >= 0 && fi <= nx - 1 && fj >= 0 && fj <= ny - 1)) return NaN;
  const i = Math.min(nx - 2, Math.floor(fi)), j = Math.min(ny - 2, Math.floor(fj)), tx = fi - i, ty = fj - j;
  let sum = 0, weight = 0;
  for (const [di, dj, w] of [[0, 0, (1 - tx) * (1 - ty)], [1, 0, tx * (1 - ty)], [0, 1, (1 - tx) * ty], [1, 1, tx * ty]]) {
    const v = m[(j + dj) * nx + i + di];
    if (v > 0 && w > 0) { sum += w * Math.log(v); weight += w; }
  }
  return weight > 0 ? Math.exp(sum / weight) : NaN;
}

// The picture of a field for the layer on the ground, into rgba (nx × ny × 4): white, as opaque as the fog hides the
// ground; between two fields (b and f: how far towards b) when given.
export function fogPicture(rgba, a, b = null, f = 0) {
  const n = a.hides.length, mix = b && b.hides.length === n && f > 0;
  for (let k = 0; k < n; k++) {
    rgba[4 * k] = rgba[4 * k + 1] = rgba[4 * k + 2] = 255;
    rgba[4 * k + 3] = mix ? Math.round(a.hides[k] + (b.hides[k] - a.hides[k]) * f) : a.hides[k];
  }
  return rgba;
}
