// Minimal OGC API - EDR / CoverageJSON client.
import { addDerived } from './clouds.js';

// Reads the body in chunks so onBytes(loaded, total) can report download progress.
async function readJSON(r, onBytes) {
  if (!onBytes || !r.body) return r.json();
  const total = Number(r.headers.get('Content-Length')) || 0;
  const reader = r.body.getReader();
  const chunks = [];
  let loaded = 0;
  onBytes(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onBytes(loaded, total >= loaded ? total : 0); // total is unusable if the body was compressed
  }
  const buf = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return JSON.parse(new TextDecoder().decode(buf));
}

// What went wrong with a request, in words for the user. fetch() itself only says "Failed to fetch" for a server that
// is down, a host that does not exist, a refused certificate and a missing CORS header alike: the browser does not
// tell a page which of these it was.
function requestError(url, e) {
  let host = url;
  try { host = new URL(url).host; } catch { /* not a URL: named as it is */ }
  let message;
  if (e instanceof TypeError) {
    message = `No answer from ${host}: the server is down or cannot be reached, or it does not accept requests from this page (CORS, or an https certificate the browser does not trust)`;
  } else if (e instanceof SyntaxError) {
    message = `${host} did not answer with JSON: is this an EDR address? (${url})`;
  } else {
    return e;
  }
  const err = new Error(message, { cause: e });
  err.noAnswer = e instanceof TypeError;
  return err;
}

export async function fetchJSON(url, { signal, retries = 2, onBytes } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) {
        // The description the server gives, otherwise the address that was asked (HTTP/2 has no status text)
        let msg = `HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ''}`, description;
        try {
          description = (await r.json()).description;
        } catch { /* body is not JSON */ }
        msg += description ? `: ${description}` : ` for ${url}`;
        const err = new Error(msg);
        err.status = r.status;
        throw err;
      }
      return await readJSON(r, onBytes);
    } catch (e) {
      if (e.name === 'AbortError' || (e.status >= 400 && e.status < 500)) throw e;
      if (e instanceof SyntaxError) throw requestError(url, e); // the same answer would come again
      lastErr = e;
      if (attempt < retries) await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
    }
  }
  throw requestError(url, lastErr);
}

export const toIso = (t) => new Date(t).toISOString().replace('.000Z', 'Z');

function parseDuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s);
  if (!m) return 3600e3;
  return ((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0)) * 1000;
}

// Expands EDR temporal "values" such as "R60/2026-11-05T19:00:00Z/PT1H" into ISO timestamps.
export function parseTemporalValues(values = []) {
  const out = [];
  for (const v of values) {
    const m = /^R(\d+)\/([^/]+)\/(P[^/]+)$/.exec(v);
    if (m) {
      const n = +m[1], start = Date.parse(m[2]), step = parseDuration(m[3]);
      for (let i = 0; i < n; i++) out.push(toIso(start + i * step));
    } else if (!v.includes('/') && !Number.isNaN(Date.parse(v))) {
      out.push(toIso(Date.parse(v)));
    }
  }
  return out;
}

function parseZ(z) {
  const v = z.includes('/') ? z.split('/').map(Number) : z.split(',').map(Number);
  return [Math.min(...v), Math.max(...v)];
}

// Splits ".../collections/{id}[/instances/{id}]/cube?..." into its parts.
export function parseCubeUrl(str) {
  const u = new URL(str.trim());
  const m = /^(.*\/collections\/[^/]+)(?:\/instances\/([^/]+))?\/cube\/?$/.exec(u.origin + u.pathname);
  if (!m) throw new Error('Not an EDR cube URL (…/collections/{id}[/instances/{id}]/cube)');
  const p = u.searchParams;
  const out = { collectionUrl: m[1], instance: m[2] ? decodeURIComponent(m[2]) : '' };
  if (p.get('bbox')) out.bbox = p.get('bbox').split(',').map(Number);
  if (p.get('datetime')) out.datetime = p.get('datetime');
  if (p.get('parameter-name')) out.parameter = p.get('parameter-name').split(',')[0];
  if (p.get('z')) out.levels = parseZ(p.get('z'));
  if (p.get('crs')) out.crs = p.get('crs');
  return out;
}

// bbox is in the coordinates of crs (EDR §8.2.4): lon/lat without crs, rotated degrees for a native rotated pole grid.
// resolution: [x, y] points the server resamples to (EDR resolution-x / resolution-y), for servers that support it
export function buildCubeUrl({ collectionUrl, instance, bbox, datetime, params, z, crs, resolution }) {
  const base = collectionUrl.replace(/\/+$/, '') +
    (instance ? `/instances/${encodeURIComponent(instance)}` : '') + '/cube';
  const q = [`bbox=${bbox.join(',')}`, `z=${z}`];
  if (datetime) q.push(`datetime=${datetime}`);
  q.push(`parameter-name=${params.join(',')}`);
  if (crs) q.push(`crs=${encodeURIComponent(crs)}`);
  if (resolution) q.push(`resolution-x=${resolution[0]}`, `resolution-y=${resolution[1]}`);
  return `${base}?${q.join('&')}`;
}

// One column of the model: the values of some parameters on every model level at a point. An EDR position query, a
// few kB whatever the size of the grid. Returns per parameter a Map of level value → value (levels without data
// there are left out).
export async function loadLevelColumn({ collectionUrl, instance, lon, lat, datetime, params, levels }, { signal } = {}) {
  const base = collectionUrl.replace(/\/+$/, '') + (instance ? `/instances/${encodeURIComponent(instance)}` : '') + '/position';
  const q = [`coords=${encodeURIComponent(`POINT(${lon} ${lat})`)}`, `z=${Math.min(...levels)}/${Math.max(...levels)}`];
  if (datetime) q.push(`datetime=${datetime}`);
  q.push(`parameter-name=${params.join(',')}`);
  const json = await fetchJSON(`${base}?${q.join('&')}`, { signal, retries: 0 }); // not worth waiting for
  const out = Object.fromEntries(params.map((name) => [name, new Map()]));
  for (const cov of coveragesOf(json)) {
    const zv = axisValues(cov.domain?.axes?.z);
    if (!zv) continue;
    for (const name of params) {
      const range = cov.ranges?.[name];
      if (!range) continue;
      forEachValue(range, (k, j, i, val) => {
        if (val === val && val > FILL_VALUE) out[name].set(Number(zv[k]), val); // not outside the model domain
      });
    }
  }
  return out;
}

// Pressure (hPa) → ISA altitude (km), tropospheric + isothermal stratospheric layer.
export function isaAltitudeKm(p) {
  if (p >= 226.32) return 44.3308 * (1 - (p / 1013.25) ** 0.190263);
  return 11 + 6.3416 * Math.log(226.32 / p);
}

/**
 * The height (km) of every level of a column above its lowest level, from its pressure (a Map of level → hPa or Pa)
 * and, when the column has them, its temperature and dew point (°C or K): the thickness of every layer from its
 * own air (the hypsometric equation, with the virtual temperature where the dew point is known), so the heights are
 * the model's. Without a temperature for every level: the ISA altitude of the pressures, which is a few percent
 * off where the air is colder or warmer than the standard atmosphere.
 * Returns { km: Map of level → km, fromModel: whether the temperature was used }.
 */
export function columnHeightsKm({ pressure, temperature, dewPoint }) {
  const levels = [...pressure.keys()].filter((l) => pressure.get(l) > 0).sort((a, b) => pressure.get(b) - pressure.get(a)); // the lowest first
  const km = new Map();
  if (!levels.length) return { km, fromModel: false };
  const toHpa = pressure.get(levels[0]) > 2000 ? 0.01 : 1; // Pa: no air is at 2000 hPa
  const hpa = (l) => pressure.get(l) * toHpa;
  const fromModel = !!temperature && levels.every((l) => temperature.has(l));
  if (!fromModel) {
    const surface = isaAltitudeKm(hpa(levels[0]));
    for (const l of levels) km.set(l, isaAltitudeKm(hpa(l)) - surface);
    return { km, fromModel };
  }
  const zero = temperature.get(levels[0]) > 100 ? 273.15 : 0; // of the values: K, or °C (no air is above 100 °C)
  // Virtual temperature (K): that of dry air as light as this air with its water vapour
  const virtual = (l) => {
    const t = temperature.get(l) - zero; // °C
    if (!dewPoint?.has(l)) return t + 273.15;
    const td = Math.min(dewPoint.get(l) - zero, t);
    const e = 6.1094 * Math.exp((17.625 * td) / (td + 243.04)); // vapour pressure, hPa
    return (t + 273.15) * (1 + 0.61 * ((0.622 * e) / Math.max(hpa(l) - e, 1e-6)));
  };
  let h = 0;
  km.set(levels[0], 0);
  for (let n = 1; n < levels.length; n++) {
    // R T / g of the layer's mean air, times the logarithm of the pressures across it
    h += ((287.053 * 0.5 * (virtual(levels[n]) + virtual(levels[n - 1]))) / 9.80665) * Math.log(hpa(levels[n - 1]) / hpa(levels[n])) / 1000;
    km.set(levels[n], h);
  }
  return { km, fromModel };
}

function coveragesOf(json) {
  if (json.type === 'CoverageCollection') {
    return json.coverages.map((c) => ({ domain: c.domain || json.domain, ranges: c.ranges }));
  }
  return [{ domain: json.domain, ranges: json.ranges }];
}

function axisValues(ax) {
  if (!ax) return null;
  if (ax.values) return ax.values;
  if (ax.num != null) {
    const n = ax.num;
    return Array.from({ length: n }, (_, i) => (n === 1 ? ax.start : ax.start + (i * (ax.stop - ax.start)) / (n - 1)));
  }
  return null;
}

// Calls fn(zIndex, yIndex, xIndex, value, flatIndex) for every cell of an NdArray range (first time step only).
function forEachValue(range, fn) {
  const names = range.axisNames, shape = range.shape;
  const stride = {};
  let s = 1;
  for (let i = names.length - 1; i >= 0; i--) {
    stride[names[i]] = s;
    s *= shape[i];
  }
  const size = (n) => (names.includes(n) ? shape[names.indexOf(n)] : 1);
  const nz = size('z'), ny = size('y'), nx = size('x');
  const sz = stride.z ?? 0, sy = stride.y ?? 0, sx = stride.x ?? 0;
  const v = range.values;
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const idx = k * sz + j * sy + i * sx;
        const val = v[idx];
        fn(k, j, i, val == null ? NaN : val, idx);
      }
}

const FILL_VALUE = -9999; // returned outside the model domain

export const MAX_POINTS_PER_LEVEL = 100000; // 'auto' horizontal step keeps levels below this size

/**
 * Loads a 3D cube into a regular grid with x/y ascending and levels ascending.
 * data[param][(k * ny + j) * nx + i]
 * `lons`/`lats` hold the x/y axis values: lon/lat, or rotated lon/lat for a native rotated pole grid.
 *
 * `stride` ('auto' or n) averages n×n blocks of server grid points while ingesting, so large
 * areas such as the full model domain stay manageable.
 * Levels are fetched in chunks of `levelsPerRequest`, `concurrency` requests at a time. `levels` lists the
 * level values to load, top first (e.g. model levels 1, 2, …, or pressure levels 300, 500, 850); `allLevels`
 * all values of the collection. A chunk of consecutive values is requested as a range (z=a/b), otherwise as a
 * list (z=a,b,c). Without `levels`: every `levelStep`-th integer level from levelFrom to levelTo.
 * angleParams: parameters that are directions in degrees; these are averaged as unit vectors.
 * derive: fields computed from the loaded ones (see clouds.js addDerived).
 */
const DEG = Math.PI / 180;

export async function loadCube(o, { signal, onProgress, onUrl } = {}) {
  // The level values to load (top first), or every levelStep-th integer level from levelFrom to levelTo
  let levels = o.levels ? [...o.levels] : [];
  if (!o.levels) {
    const levelStep = Math.max(1, Math.round(o.levelStep) || 1);
    for (let l = o.levelFrom; l <= o.levelTo; l += levelStep) levels.push(l);
  }
  // All level values of the collection, to tell whether a chunk is a consecutive run (a range request)
  const allLevels = o.allLevels || levels;
  const levelIndex = new Map(levels.map((l, k) => [l, k]));
  const params = [...new Set(o.params)];
  const angleParams = (o.angleParams || []).filter((p) => params.includes(p)); // directions in degrees
  let grid = null;

  // Maps source indices (server order) to averaged, ascending block indices; -1 = dropped edge.
  const blockAxis = (vals, stride) => {
    const n = vals.length, rev = vals[0] > vals[n - 1];
    const sorted = rev ? [...vals].reverse() : vals;
    const nb = Math.max(1, Math.floor(n / stride));
    const centers = Array.from({ length: nb }, (_, b) => {
      let s = 0, c = 0;
      for (let i = b * stride; i < Math.min(n, (b + 1) * stride); i++) { s += sorted[i]; c++; }
      return s / c;
    });
    const map = Int32Array.from({ length: n }, (_, i) => {
      const b = Math.floor((rev ? n - 1 - i : i) / stride);
      return b < nb ? b : -1;
    });
    return { centers, map };
  };

  const ensureGrid = (domain) => {
    if (grid) return;
    const xs = axisValues(domain.axes.x).map(Number);
    const ys = axisValues(domain.axes.y).map(Number);
    // Already within the requested resolution-x/-y: the server reduced the grid, so it is not averaged again.
    // A server that ignores resolution-x/-y sends every cell, which is then averaged here as before.
    const serverReduced = !!o.resolution && xs.length <= o.resolution[0] && ys.length <= o.resolution[1];
    const stride = serverReduced ? 1
      : o.stride && o.stride !== 'auto' ? Math.max(1, Math.round(o.stride))
        : Math.max(1, Math.ceil(Math.sqrt((xs.length * ys.length) / MAX_POINTS_PER_LEVEL)));
    const bx = blockAxis(xs, stride), by = blockAxis(ys, stride);
    const nx = bx.centers.length, ny = by.centers.length, nz = levels.length;
    grid = {
      nx, ny, nz, levels, stride, serverReduced,
      sourceSize: [xs.length, ys.length],
      lons: bx.centers,
      lats: by.centers,
      imap: bx.map,
      jmap: by.map,
      sum: Object.fromEntries(params.map((p) => [p, new Float32Array(nx * ny * nz)])),
      count: Object.fromEntries(params.map((p) => [p, new Uint8Array(nx * ny * nz)])),
      // Directions (degrees) are averaged as unit vectors: sum holds the sines, sumCos the cosines
      sumCos: Object.fromEntries(angleParams.map((p) => [p, new Float32Array(nx * ny * nz)])),
    };
  };

  let valuesRead = 0, valuesMissing = 0; // every value received from the server, and those without data
  const ingest = (json, fallbackLevel) => {
    for (const cov of coveragesOf(json)) {
      ensureGrid(cov.domain);
      const zv = axisValues(cov.domain.axes.z) ?? [fallbackLevel];
      const { nx, ny, imap, jmap } = grid;
      for (const [name, range] of Object.entries(cov.ranges)) {
        const sum = grid.sum[name], count = grid.count[name], sumCos = grid.sumCos[name];
        if (!sum) continue;
        forEachValue(range, (kc, j, i, val) => {
          valuesRead++;
          if (val !== val || val <= FILL_VALUE) { valuesMissing++; return; }
          const k = levelIndex.get(Number(zv[kc]));
          const ti = imap[i], tj = jmap[j];
          if (k === undefined || ti < 0 || tj < 0) return;
          const idx = (k * ny + tj) * nx + ti;
          if (sumCos) {
            sum[idx] += Math.sin(val * DEG);
            sumCos[idx] += Math.cos(val * DEG);
          } else {
            sum[idx] += val;
          }
          count[idx]++;
        });
      }
    }
  };

  // levelsPerRequest is the most levels in one request; the levels are spread evenly over the requests (22 levels
  // with at most 8 per request: 8, 7, 7). The requests run in parallel and a server reads level after level, so
  // the load takes as long as the largest request.
  const perRequest = Math.max(1, Math.round(o.levelsPerRequest) || levels.length);
  const chunks = [];
  for (let n = 0, left = Math.ceil(levels.length / perRequest); left > 0; left--) {
    const size = Math.ceil((levels.length - n) / left);
    chunks.push(levels.slice(n, n + size));
    n += size;
  }
  // A range (z=a/b) when the chunk is a consecutive run of the collection's levels, otherwise a list (z=a,b,c)
  const position = new Map(allLevels.map((l, n) => [l, n]));
  const consecutive = (c) => c.every((l, n) => n === 0 || position.get(l) === position.get(c[0]) + n);
  const zOf = (c) => {
    if (c.length === 1) return `${c[0]}`;
    if (consecutive(c)) return `${Math.min(c[0], c.at(-1))}/${Math.max(c[0], c.at(-1))}`;
    return c.join(',');
  };
  const req = (c) => buildCubeUrl({ ...o, params, z: zOf(c) });
  onUrl?.(req(chunks[0]));

  if (chunks.length === 1) {
    onProgress?.({ phase: 'waiting' });
    const json = await fetchJSON(req(chunks[0]), {
      signal,
      onBytes: (loaded, total) => onProgress?.({ phase: 'downloading', done: loaded, total }),
    });
    onProgress?.({ phase: 'parsing' });
    ingest(json, chunks[0][0]);
  } else {
    const inner = new AbortController();
    const onAbort = () => inner.abort();
    signal?.addEventListener('abort', onAbort);
    let next = 0, done = 0, requestsDone = 0;
    const progress = () => onProgress?.({
      phase: 'levels', done, total: levels.length, requestsDone, requests: chunks.length,
    });
    progress();
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++];
        ingest(await fetchJSON(req(c), { signal: inner.signal }), c[0]);
        done += c.length;
        requestsDone++;
        progress();
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(o.concurrency || 6, chunks.length) }, worker));
    } catch (e) {
      inner.abort();
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  if (!grid) throw new Error('No data returned');
  grid.data = {};
  for (const p of params) {
    const sum = grid.sum[p], count = grid.count[p], sumCos = grid.sumCos[p];
    grid.data[p] = sumCos
      ? sum.map((s, n) => (count[n] ? ((Math.atan2(s, sumCos[n]) / DEG) + 360) % 360 : NaN))
      : sum.map((s, n) => (count[n] ? s / count[n] : NaN));
  }
  delete grid.sum;
  delete grid.count;
  delete grid.sumCos;
  grid.requests = chunks.length;
  grid.valuesRead = valuesRead;
  grid.valuesMissing = valuesMissing;
  return addDerived(grid, o.derive); // fields computed from the loaded ones, e.g. relative humidity
}
