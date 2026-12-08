import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import * as topojson from 'topojson-client';
import { VECTOR_LAYER, drawVectorMap, landPolygons, gridProjection } from './vectormap.js';
import { fetchJSON, parseTemporalValues, parseCubeUrl, toIso, loadCube, loadLevelColumn, columnHeightsKm, isaAltitudeKm, MAX_POINTS_PER_LEVEL } from './edr.js';
import { frameStoreUsage, clearFrames, evictFrames, storeLimit } from './framestore.js';
import { marchingCubes } from './isosurface.js';
import { COLORMAP_NAMES, makeColormapTexture, drawColorbar, hexToRgb } from './colormaps.js';
import { resampleVolume, createVolumeMaterial, createVolumeTexture, createWindTexture, updateVolumeCamera, SUN_TINT_GLSL, sunTint } from './volume.js';
import { nativeCubeCrs, bboxToRot, bboxToGeo } from './gridcrs.js';
import { Streamlines } from './streamlines.js';
import { KNMI_BUILDINGS } from './knmibuildings.js';
import { cloudFromHumidity } from './clouds.js';
import { surfaceCollectionUrl, visibilityParamOf, visibilityField, visibilityAt, visibilityName, visibilityText, fogPicture, MIST_HIDES, FOG_HIDES, FOG_M, MIST_M } from './fog.js';
import { sunPosition, moonPosition, skyEcef, enuFrame, dot, ecefOf } from './sun.js';
import { STARS, STAR_NAMES } from './stars.js';
import { makeGlobe, EARTH_RADIUS } from './globe.js';

// three.js' exponential fog fades with the square of the distance; air does so with the distance itself
// (Beer–Lambert), which is what a visibility is defined by. Used for the visibility while walking (see updateHaze).
// And the fog's distance per pixel (1 / gl_FragCoord.w is the view depth with a perspective camera) instead of
// from the corners of the triangles: the map under the data and the earth around it are two triangles of thousands
// of km each, and between such corners the distance to the ground at your feet comes out thousands of km wrong.
THREE.ShaderChunk.fog_fragment = THREE.ShaderChunk.fog_fragment
  .replace('fogDensity * fogDensity * vFogDepth * vFogDepth', 'fogDensity * vFogDepth')
  .replaceAll('vFogDepth', '( 1.0 / gl_FragCoord.w )');

// No instance or time: runs expire on the server, so startup takes the latest run and its first time
const DEFAULT_COLLECTION = 'https://geoservices.knmi.nl/edr/collections/uwcw-ha-det-dini-5p5km.ml';
const DEFAULT_URL = `${DEFAULT_COLLECTION}/cube?bbox=3,50.7,7.3,53.6&z=1/90&parameter-name=wind_speed_ml`;
const WMS_URL = 'https://geoservices.knmi.nl/wms?DATASET=baselayers&';
// Natural Earth 1:50M countries (world-atlas 2.0.2), in the repository (public/data, 756 kB, 230 kB gzipped), so no
// remote service is asked for it; the 1:10M file would be 3.7 MB. Absolute, as the vector worker fetches it too.
const BORDERS_URL = new URL('data/countries-50m.json', document.baseURI).href;
// The large and medium airports of the world (OurAirports, public domain): [lon, lat, 1 for a large one, code, name]
const AIRFIELDS_URL = new URL('data/airfields.json', document.baseURI).href;

// Derived parameter: wind speed with the wind direction, for streamlines. Offered when a collection has both
// wind_speed… and wind_from_direction… or wind_direction… (any separator, same suffix); the direction is where
// the wind comes from, as usual in meteorology.
const WIND_OPTION = '__wind__';
function windPairOf(collection) {
  const ids = Object.keys(collection?.parameter_names || {});
  for (const speed of ids) {
    const m = /^wind([-_])speed(.*)$/i.exec(speed);
    if (!m) continue;
    const dir = ids.find((id) => new RegExp(`^wind[-_](from[-_])?direction${m[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(id));
    if (dir) return { speed, dir };
  }
  return null;
}

// Derived parameter: cloud fraction (%) from the air temperature and the dew point (see clouds.js). Offered when a
// collection has both air_temperature… and dew_point_temperature… (any separator, same suffix). The cube worker
// adds the relative humidity; the cloud fraction follows from it for the critical relative humidity in the view bar
// (Cloud RH in the view bar), see ensureCloud.
const CLOUD_OPTION = '__cloud__';
// The same clouds, moving with the wind between two times of an animation instead of fading from the one into the
// other (see windVolume): for collections that also have the wind speed and direction
const CLOUD_WIND_OPTION = '__cloud_wind__';
const isCloudOption = (v) => v === CLOUD_OPTION || v === CLOUD_WIND_OPTION;
const CLOUD_PARAM = 'cloud_fraction_derived'; // the derived fields in grid.data
const CLOUD_RH_PARAM = 'relative_humidity_derived';
// Base map choice without a map: the ground in one colour (see buildGround), e.g. for walking, where a map of the
// whole area is one blurred pixel at your feet
const PLAIN_LAYER = 'plain:ground';
const PLAIN_GROUND = 0x6f7d52; // grass and soil

// The look of the derived clouds (as preset fields, see applyStyle; a vertical scale of 1 is true scale): applied by the cloud presets, and when the
// parameter is switched to Clouds by hand (see styleForSelection)
const CLOUD_STYLE = {
  renderMode: 'volume',
  volStyle: '0', // fill above
  volColor: 'cmap', // the colour-bar range, the same for every time
  colormap: 'greys',
  range: [0, 100],
  cloudRh: 50,
  threshold: 80.5,
  density: 1.6,
  vscale: 10,
};
function cloudPairOf(collection) {
  const ids = Object.keys(collection?.parameter_names || {});
  for (const t of ids) {
    const m = /^air[-_]temperature(.*)$/i.exec(t);
    if (!m) continue;
    const td = ids.find((id) => new RegExp(`^dew[-_]?point[-_]temperature${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(id));
    if (td) return { t, td };
  }
  return null;
}

// Vertical coordinate of a collection: from its VERTCRS when the server gives one, otherwise (adaguc gives
// 'customvrs') from the names: …pl → pressure levels (hPa), …hagl/…height → height above ground (m), otherwise model
// levels (1 = top). Level values are ordered top first, as the scene expects (k = 0 is the highest level).
// km: what one unit of a height level is in km (0.001 for metres).
const VERTICAL_KINDS = {
  level: { label: 'model levels', unit: '', text: (v) => `L${v}` },
  pressure: { label: 'pressure levels', unit: 'hPa', text: (v) => `${v} hPa` },
  height: { label: 'heights', unit: 'm', text: (v) => `${v} m`, km: 0.001 },
};
// Heights given in km, like the 0.125, 0.375, … km of a 3D radar composite
const HEIGHTS_IN_KM = { label: 'heights', unit: 'km', text: (v) => `${v} km`, km: 1 };
// The unit and the label of the levels of a loaded grid
const verticalInfo = (g) => (g.vkind === 'height' && g.vkm === 1 ? HEIGHTS_IN_KM : VERTICAL_KINDS[g.vkind]);
function verticalKindOf(collection) {
  // A real vertical CRS (e.g. VERTCRS["Atmospheric pressure",…,UNIT["hPa",100]]) says it directly
  const vrs = String(collection?.extent?.vertical?.vrs || '').toLowerCase();
  if (/vertcrs/.test(vrs)) {
    if (/pressure|hpa/.test(vrs)) return 'pressure';
    if (/height|altitude|metre|meter/.test(vrs)) return 'height';
  }
  const names = [collection?.id || '', ...Object.keys(collection?.parameter_names || {})].join(' ').toLowerCase();
  if (/(^|[._\s-])pl(\b|$)/.test(names)) return 'pressure';
  if (/(^|[._\s-])(a?hagl|height)(\b|$)/.test(names)) return 'height';
  return 'level';
}
function verticalOf(collection) {
  let kind = verticalKindOf(collection), info = VERTICAL_KINDS[kind];
  const values = [...new Set((collection?.extent?.vertical?.values || []).map(Number).filter(Number.isFinite))];
  // Nothing in the names, and levels that are not whole numbers, between 0 and 100: heights in km. Model levels and
  // pressure levels are whole numbers; levels that all stay below 1.5 are more likely sigma levels (1 = the ground).
  const highest = Math.max(...values);
  if (kind === 'level' && values.length > 1 && values.some((v) => !Number.isInteger(v)) && Math.min(...values) >= 0 && highest > 1.5 && highest <= 100) {
    kind = 'height';
    info = HEIGHTS_IN_KM;
  }
  values.sort((a, b) => (kind === 'height' ? b - a : a - b)); // top first: low pressure / high above ground
  return { kind, values, ...info };
}

// Pressure on model levels, named air_pressure_ml or air-pressure-ml depending on the server.
const pressureParamOf = (collection) =>
  Object.keys(collection?.parameter_names || {}).find((id) => /^air[-_]pressure[-_]ml$/.test(id)) || 'air_pressure_ml';

// Vertical coordinate "Height per level" (vmode 'heights'): every model level at one height above the surface, from
// the pressure, temperature and dew point in one column of the model (see ensureLevelHeights, columnHeightsKm). Unlike Pressure altitude it needs no pressure field
// with every time, and the scene keeps its shape from time to time (so the in-between frames stay on the GPU); the
// heights do not follow the terrain or the weather.
// Levels at their own height in the scene, instead of evenly spaced
const placedByHeight = (g) => g.vkind === 'pressure' || g.vkind === 'height' ||
  (g.vmode === 'pressure' && !!g.data[g.pressureParam]) || (g.vmode === 'heights' && !!g.levelKm);
const levelHeights = new Map(); // collection URL → Map of level → km, once loaded
// The heights (km) of these levels (top first), or null when they are not known (yet), or not all of them
function levelHeightsOf(collectionUrl, levels) {
  const known = levelHeights.get(collectionUrl);
  if (!known) return null;
  const km = levels.map((l) => known.get(l));
  return km.every((v, k) => v === v && v != null && (k === 0 || v < km[k - 1])) ? km : null;
}

// The clouds from space (see the presets of that name) for the DINI model levels of geoservices.knmi.nl: the clouds
// moving with the wind, on the globe, seen from high above the south of the domain.
// With step 2 geoservices sends every 2nd cell of the native grid (resolution-x/-y): a time is 44 levels of 338×282
// of the 676×564 cells with four parameters, some 18 MB to download. In 4 requests of 11 levels, as many as the
// server handles at once.
const cloudsFromSpace = (more = {}) => ({
  name: 'Clouds from space – DINI (geoservices)',
  description: 'The clouds moving with the wind, on the globe, seen from high above the south of the domain: cloud fraction from temperature and dew point, filled above 80.5% in greys, the model levels at their height, in true scale (vertical scale ×1), 150 km visibility, with the sun, moon and star names and the minimap; orbiting with the mouse. A time is some 18 MB to load.',
  collectionUrl: DEFAULT_COLLECTION,
  crs: 'native',
  bbox: 'full',
  stride: '2', // every 2nd cell, from the server: 338×282 of the 676×564 cells
  levelStep: 2,
  levelsPerRequest: 11, // all four parameters, the 44 levels in 4 requests
  parameter: CLOUD_WIND_OPTION,
  levels: [4, 90],
  ...CLOUD_STYLE,
  vscale: 1,
  walkHeight: 5, // m, when you go walking
  visibility: 150, // km
  box: false,
  minimap: true,
  baseLayer: VECTOR_LAYER, // land and sea from Natural Earth vectors
  sky: true,
  earth: true,
  globe: true,
  sun: true, // the sun and moon at the shown time
  starNames: true,
  tween: -1, // continuous: on the GPU while only the volume is shown
  frameTime: 4000, // 4 s per time of the animation
  tour: false,
  view: { azimuth: 190, elevation: 42, distance: 1 }, // from the south, high above Spain
  ...more,
});
// One-click views. collectionUrl: switch to this collection first (latest instance);
// crs: 'native' = the model's own grid (when the collection offers it), otherwise EPSG:4326;
// bbox: 'full' = model domain extent, or [W, S, E, N]; levels: 'all' or [from, to];
// vmode: the vertical coordinate of model levels ('heights', 'pressure' or 'level'; presets without it use 'heights':
// every level at its height, see placedByHeight);
// stride: horizontal step ('auto' or 1–8); levelStep: vertical step (every n-th level, 1–8); gridCells: draw the grid cells;
// sky / earth: sky with horizon and stars, earth surface around the data;
// threshold sets the first isosurface value (also the volume's fill threshold); density: volume density (0.05–20);
// quality: the volume's ray-marching steps (64–768, default 320);
// resolution: [x, y] points the server resamples to (EDR resolution-x/-y), for servers with a size limit;
// levelsPerRequest: the most levels per cube request (they are spread evenly over the requests);
// parameter: a parameter id, or a derived one (WIND_OPTION, CLOUD_OPTION); colormap: one of COLORMAP_NAMES (default
// turbo); volColor: the volume colour ('fit', 'cmap' or 'iso', default fit); cloudRh: the critical relative humidity
// (%) of the derived clouds; range: [min, max] of the colour bar instead of the auto range (presets without it use
// the auto range); walk: start walking (see startWalk) once the data is shown; frameTime: the animation's time per
// frame in ms (one of the view's choices: 250, 500, 1000, 2000, 4000, 8000); walkHeight: the walker's eyes in m (one of the
// Height choices); visibility: the visibility in km (one of the choices of Visibility; presets without it switch it off); box: false hides the box around
// the data; minimap: true shows the minimap and the compass; featured: listed on top, the others under
// "More presets"; play: true starts the animation; smooth: true switches Smooth (30 fps) on; realLight: true lights the scene as it really is at the time (with sun: true); prefetch: the times loaded ahead while animating (1–3, default 2); bgLoad: true loads the other
// times in the background while not animating (presets without it switch that off).
const PRESETS = [
  {
    name: 'Jet stream – DINI (geoservices)',
    featured: true,
    description: 'KNMI UWCW HARMONIE DINI 5.5 km from geoservices.knmi.nl, on its native rotated pole grid: wind speed on the full domain, every 4th model level from level 4, 4×4 averaged, volume filled above 50 kt, vertical scale ×50',
    collectionUrl: DEFAULT_COLLECTION,
    crs: 'native', // the model's rotated pole grid, without resampling to lon/lat
    bbox: 'full',
    stride: '4', // horizontal step: 'auto' or 1–8
    levelStep: 4,
    levelsPerRequest: 8,
    parameter: 'wind_speed_ml',
    levels: [4, 90], // from level 4: the levels above are near the model top
    renderMode: 'volume',
    volStyle: '0', // 0 = fill above, 1 = fill below, 2 = band
    threshold: 50,
    density: 2.2,
    vscale: 50, // the jet stream, 10 km up, some 500 km of the map high: it stands out over the 3700 km of the domain
    sky: true,
    earth: true,
    globe: false,
    sun: false,
    starNames: false,
    tour: false,
    baseLayer: VECTOR_LAYER,
  },
  {
    name: 'Jet stream core on the globe – DINI (geoservices)',
    description: 'As the DINI preset, on the globe at night: only the core of the jet stream (volume filled above 93.5 kt, coloured over the filled range), with the sun, moon and stars at the shown time and the star names, vertical scale ×25',
    collectionUrl: DEFAULT_COLLECTION,
    crs: 'native',
    bbox: 'full',
    stride: '4',
    levelStep: 4,
    levelsPerRequest: 8,
    parameter: 'wind_speed_ml',
    levels: [4, 90],
    renderMode: 'volume',
    volStyle: '0',
    threshold: 93.5,
    density: 0.83,
    vscale: 25,
    sky: true,
    earth: true,
    globe: true,
    sun: true,
    starNames: true,
    tween: -1, // continuous: on the GPU while only the volume is shown
    baseLayer: VECTOR_LAYER,
    view: { azimuth: 150, elevation: 30, distance: 0.95 }, // from the south-east, above the Mediterranean
  },
  {
    name: 'Jet streams – global (ECMWF IFS, meteocore)',
    description: 'ECMWF IFS 0.25° from FMI meteocore: wind speed on all 14 pressure levels (1000–10 hPa) at their height, the whole Earth resampled by the server to 720×360 points, on the globe, volume filled above 33 m/s (≈ 64 kt), with the sun, moon and stars, flying around',
    collectionUrl: 'https://meteocore.app.meteo.fi/edr/collections/ecmwf-ifs-pressure',
    crs: '',
    bbox: 'full',
    stride: '1', // the server already resamples
    levelStep: 1,
    resolution: [720, 360], // 0.5°
    levelsPerRequest: 1, // meteocore counts 2 values per cell: 720 × 360 × 2 = 518 k, within its limit of a million
    parameter: 'ws',
    levels: 'all',
    renderMode: 'volume',
    volStyle: '0',
    threshold: 33,
    density: 0.8,
    vscale: 20,
    sky: true,
    earth: true,
    globe: true,
    sun: true,
    starNames: true,
    tween: -1,
    tour: true,
    baseLayer: VECTOR_LAYER, // land and sea from Natural Earth vectors: the whole world, without a WMS
  },
  {
    name: 'Jet stream – Nordic (MEPS, meteocore)',
    description: 'MEPS forecast from FMI meteocore: wind speed on 13 pressure levels (1000–50 hPa) at their height, resampled by the server to 300×300 points, volume filled above 25 m/s (≈ 50 kt), vertical scale ×75',
    collectionUrl: 'https://meteocore.app.meteo.fi/edr/collections/meps-netcdf-pressure',
    crs: '',
    bbox: 'full',
    stride: '1', // the server already resamples
    levelStep: 1,
    resolution: [300, 300], // the full domain at the native 2.5 km grid is over the server's limit of 1 M values per request
    levelsPerRequest: 5, // 5 × 300 × 300 points × 2 values = 900 k, within the limit
    parameter: 'wind_speed_pl',
    levels: 'all',
    renderMode: 'volume',
    volStyle: '0',
    threshold: 25,
    density: 2.2,
    vscale: 75,
    sky: true,
    earth: true,
    globe: false,
    sun: false,
    starNames: false,
    tour: false,
    baseLayer: VECTOR_LAYER,
  },
  cloudsFromSpace({ featured: true }),
  // The same clouds from a plane: flying through them by itself, in the light of the time
  cloudsFromSpace({
    name: 'Clouds by plane – DINI (geoservices)',
    description: 'The clouds moving with the wind on the globe, seen from a plane that flies through them by itself (Fly around as plane, slow), in the light there really is at the shown time (Realistic light), with the animation playing at 8 s per time: cloud fraction from temperature and dew point, filled above 80.5%, the model levels at their height, in true scale (vertical scale ×1), 150 km visibility. A time is some 18 MB to load, so the animation waits for the times it has not loaded yet.',
    featured: true,
    gridCells: false, realLight: true, tour: 'plane-slow',
    frameTime: 8000, play: true, // the animation starts, 8 s per time
    smooth: true, // always moving: 30 frames a second matter more than the last pixel of the clouds
  }),
];
// Scene units per km of height at vertical scale ×1: 1, as the map has (a unit per km), so everything in true scale
// then. The vertical scale is the only thing that stretches the heights of the data.
const KM_SCALE = 1;
const MAX_ISO_LINES = 4;

const $ = (id) => document.getElementById(id);
let renderFrames = 3; // frames still to draw, see requestRender

const state = {
  collection: null,
  instances: [],
  grid: null, // loaded cube, see edr.js loadCube
  geo: null, // world coordinates derived from grid
  isos: [],
  borders: null, // [[ [lon, lat], ... ], ...]
  abort: null,
  volume: null, // { mesh, tex }
  layers: [], // extra layers: other parameters drawn in the same view, see addLayer
  mapTex: {}, // slot ('ground', 'earth') → { url, promise, tex }: cached WMS base map textures
};

// ---------------------------------------------------------------- scene

const canvas = $('c');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

// The clock everything that moves by itself goes by (flying around, the animation, the sky): the real time, or
// while a movie is recorded the time of the frame being drawn (see recordMovie), which goes on a frame at a time
// however long a frame takes. After a movie the clock goes on from where the movie ended (clockOffset), so nothing
// jumps.
const movie = { active: false, now: 0, waiters: [], stop: null };
let clockOffset = 0;
const appNow = () => (movie.active ? movie.now : performance.now() - clockOffset);
// The next frame: the next one the display shows, or the next one of the movie
const nextFrame = () => new Promise((res) => (movie.active ? movie.waiters.push(res) : requestAnimationFrame(res)));

// Faster while moving (Appearance → Performance, off unless ticked): while the camera moves (walking, flying, orbiting, flying around) the view is
// drawn with fewer pixels, as many as keep it at 30 frames a second or more, and sharp again when it stands still.
// Drawing the volume costs per pixel, most of all from the ground, where every pixel of the sky looks along all of
// the data. The scale goes down fast when frames take long, and up again slowly (so it does not swing).
const fastMove = { scale: 1, last: 0, ms: 0, frames: 0, fast: 0, still: 0 };
function setRenderScale(scale) {
  if (scale === fastMove.scale) return;
  fastMove.scale = scale;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2) * scale);
}
// Standing still for a few turns of the drawing loop (not for some time: a slow frame can take longer than any
// time to wait): sharp again
function stillFrame() {
  if (fastMove.scale === 1 || ++fastMove.still < 3) return;
  Object.assign(fastMove, { last: 0, ms: 0, frames: 0, fast: 0, still: 0 });
  setRenderScale(1);
  requestRender();
}
function movingFrame(now) {
  fastMove.still = 0;
  if (!$('fastMoveOn').checked) { setRenderScale(1); return; }
  if (fastMove.last) { fastMove.ms += now - fastMove.last; fastMove.frames++; }
  fastMove.last = now;
  if (fastMove.frames < (fastMove.ms > 400 ? 1 : 4)) return; // at once when a frame takes very long
  const ms = fastMove.ms / fastMove.frames;
  fastMove.ms = fastMove.frames = 0;
  if (ms > 34) {
    fastMove.fast = 0;
    setRenderScale(Math.max(0.3, +(fastMove.scale * (ms > 70 ? 0.7 : 0.85)).toFixed(2)));
  } else if (ms < 20 && fastMove.scale < 1 && ++fastMove.fast >= 8) { // half a second of quick frames
    fastMove.fast = 0;
    setRenderScale(Math.min(1, +(fastMove.scale / 0.92).toFixed(2)));
  }
}
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0f1419);

// Smooth (Appearance → Performance → Smooth, 30 fps): the volumes (the clouds, a jet stream) are drawn with fewer pixels and
// scaled up over the rest of the view, which stays sharp: the map, the lines, the labels, the sky. A volume costs
// per pixel (every pixel is a ray through the data, with tens of samples), the rest of the scene next to nothing,
// and a volume is soft, so it loses little. As many pixels as keep the view at 30 frames a second or more: the
// scale goes down quickly when frames take long and up again slowly (so it does not swing), and when the view
// stands still it is drawn once more with all pixels.
// How: the volumes are drawn into a smaller picture of their own. First the rest of the scene into it, only for
// its depth (so what stands in front of a volume still hides it; its colours are wiped), then the volumes, which
// are on a layer of their own (1) meanwhile; then the scene as always, without the volumes, and the small picture
// over it. The picture holds colour times opacity, which is what scaling up and laying over need.
const SMOOTH = { fps: 30, lowest: 0.2 };
const smooth = {
  scale: 1, shown: 1, last: 0, ms: 0, frames: 0, calm: 0, idle: 0, sharp: false,
  target: null, size: new THREE.Vector2(), clear: new THREE.Color(),
  scene: new THREE.Scene(), camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), quad: null,
};
smooth.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
  uniforms: { map: { value: null } },
  vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
  fragmentShader: 'uniform sampler2D map; varying vec2 vUv; void main() { gl_FragColor = texture2D(map, vUv); }',
  depthTest: false, depthWrite: false, transparent: true,
  blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
}));
smooth.quad.frustumCulled = false;
smooth.scene.add(smooth.quad);
// The volumes that are drawn: the main one and those of the extra layers
function shownVolumes() {
  const out = [];
  if (state.volume && volumeGroup.visible) out.push(state.volume.mesh);
  for (const layer of state.layers) if (layer.mesh?.visible) out.push(layer.mesh);
  return out;
}
// Draws the view: as always, or with Smooth the volumes with fewer pixels
function drawView(now) {
  const volumes = shownVolumes();
  const on = $('smoothOn').checked && volumes.length > 0 && !movie.active; // a movie has all its pixels
  const scale = !on || smooth.sharp ? 1 : smooth.scale;
  smooth.shown = scale;
  if (on && !smooth.sharp) smoothPace(now);
  else smooth.last = 0;
  smooth.sharp = false;
  smooth.idle = 0;
  for (const mesh of volumes) mesh.layers.set(scale < 1 ? 1 : 0);
  if (scale >= 1) {
    renderer.render(scene, camera);
    drawOverVolumes();
    return;
  }
  const size = renderer.getDrawingBufferSize(smooth.size);
  const w = Math.max(1, Math.round(size.x * scale)), h = Math.max(1, Math.round(size.y * scale));
  smooth.target ??= new THREE.WebGLRenderTarget(w, h, { depthBuffer: true });
  if (smooth.target.width !== w || smooth.target.height !== h) smooth.target.setSize(w, h);
  // The depth of the scene, without the sky (which has none)
  const background = scene.background, sky = [skyGroup, celestialGroup, sunGroup], skyShown = sky.map((o) => o.visible);
  for (const o of sky) o.visible = false;
  renderer.setRenderTarget(smooth.target);
  renderer.render(scene, camera);
  renderer.getClearColor(smooth.clear);
  const clearAlpha = renderer.getClearAlpha();
  renderer.setClearColor(0x000000, 0);
  renderer.clear(true, false, false);
  // The volumes over nothing
  scene.background = null;
  renderer.autoClear = false;
  camera.layers.set(1);
  renderer.render(scene, camera);
  camera.layers.set(0);
  scene.background = background;
  renderer.setClearColor(smooth.clear, clearAlpha);
  sky.forEach((o, n) => { o.visible = skyShown[n]; });
  // The scene, and the volumes over it
  renderer.setRenderTarget(null);
  renderer.autoClear = true;
  renderer.render(scene, camera);
  smooth.quad.material.uniforms.map.value = smooth.target.texture;
  renderer.autoClear = false;
  renderer.render(smooth.scene, smooth.camera);
  renderer.autoClear = true;
  drawOverVolumes();
}
// What shows through the volumes: drawn once more at the end, over them (also over their smaller picture with
// Smooth), on a layer of its own. Still behind what is in front of it in the scene: the Earth, the ground.
// The airfields of fog and mist are: a cloud over an airfield does not hide its dot.
const OVER_VOLUMES = 2;
function drawOverVolumes() {
  if (!fogGroup.visible || !airfields.points.length) return;
  const background = scene.background;
  scene.background = null; // nothing is wiped
  renderer.autoClear = false;
  camera.layers.set(OVER_VOLUMES);
  renderer.render(scene, camera);
  camera.layers.set(0);
  renderer.autoClear = true;
  scene.background = background;
}
// The scale of the volumes by how long frames take: measured over frames that follow each other (a pause in
// drawing in between, when nothing changed, does not count: see smoothIdle), however long they take
function smoothPace(now) {
  if (smooth.last) { smooth.ms += Math.min(now - smooth.last, 2000); smooth.frames++; }
  smooth.last = now;
  if (smooth.frames < (smooth.ms > 300 ? 2 : 8)) return; // at once when frames take very long
  const ms = smooth.ms / smooth.frames, budget = 1000 / SMOOTH.fps;
  smooth.ms = smooth.frames = 0;
  let scale = smooth.scale;
  if (ms > budget * 1.1) {
    // The time goes with the number of pixels, the square of the scale; not all the way at once
    smooth.calm = 0;
    scale *= THREE.MathUtils.clamp(Math.sqrt(budget / ms), 0.55, 0.95);
  } else if (ms < budget * 0.8 && scale < 1 && ++smooth.calm >= 4) {
    smooth.calm = 0;
    scale *= 1.08;
  }
  smooth.scale = THREE.MathUtils.clamp(Math.round(scale * 20) / 20, SMOOTH.lowest, 1); // in steps of 5%
}
// A turn of the drawing loop without anything to draw: after a few of them the view is drawn once more, sharp
function smoothIdle() {
  smooth.last = 0; // the next frame does not follow the last one
  if (smooth.shown >= 1 || ++smooth.idle < 3) return;
  smooth.sharp = true;
  requestRender(1);
}
const camera = new THREE.PerspectiveCamera(45, 1, 1, 10000);
camera.up.set(0, 0, 1);
camera.position.set(-150, -450, 300);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.zoomToCursor = true; // the wheel zooms in on what is under the mouse, not on the orbit point

const hemiLight = new THREE.HemisphereLight(0xdde8ff, 0x2a3440, 1.4);
scene.add(hemiLight);

// Optional sky as a reference while flying: a dome with a gradient towards the zenith, a faint line at the
// true horizon, dark ground below it and stars above it. It moves with the camera, so it is infinitely far
// away: flying does not get you closer, but turning, pitching and banking show against it. Drawn first,
// behind everything else, and not affected by the depth haze.
const skyGroup = new THREE.Group();
skyGroup.visible = false;
let skyDomeMaterial; // set below; the sun and the globe change it
{
  const dome = new THREE.Mesh(
    new THREE.SphereGeometry(1, 64, 32),
    (skyDomeMaterial = new THREE.ShaderMaterial({
      uniforms: {
        sunDir: { value: new THREE.Vector3(0, 0, -1) }, daylight: { value: 0 }, space: { value: 0 },
        // The haze of a visibility (see updateHaze): its density per km (0 = none), its top in km above the eyes
        // and its colour as shown
        hazeDensity: { value: 0 }, hazeTop: { value: 1.5 }, hazeColor: { value: new THREE.Vector3(1, 1, 1) },
        hazeBelow: { value: 1000 }, // km of haze on a line of sight straight down: all of it, or the layer from above it
        // On the globe the horizon lies lower the higher you are: the cosine and sine of that angle (the dip)
        dip: { value: new THREE.Vector2(1, 0) },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 sunDir; // towards the sun, z is up
        uniform float daylight; // 0 at night (or without the sun), 1 with the sun well above the horizon
        uniform float space; // 0 near the ground, 1 from 100 km above the globe: black space
        uniform float hazeDensity, hazeTop, hazeBelow;
        uniform vec3 hazeColor;
        uniform vec2 dip;
        varying vec3 vDir;
        void main() {
          vec3 dir = normalize(vDir);
          // Sine of the elevation above the horizon, z is up: the horizon itself lies the dip below the horizontal
          float h = dir.z * dip.x + sqrt(max(1.0 - dir.z * dir.z, 0.0)) * dip.y;
          #ifdef REAL_LIGHT
            // Realistic light: the sky by where the sun is. Night, twilight and day each have their colours overhead
            // and at the horizon; the ground and the horizon line get dark with them.
            vec3 sunTo = normalize(sunDir);
            float s = sunTo.z; // sine of the sun's elevation
            float fromNight = smoothstep(-0.30, -0.05, s), toDay = smoothstep(-0.05, 0.28, s);
            vec3 zenith = mix(mix(vec3(0.008, 0.011, 0.024), vec3(0.07, 0.14, 0.38), fromNight), vec3(0.10, 0.24, 0.50), toDay);
            vec3 skyHorizon = mix(mix(vec3(0.035, 0.045, 0.075), vec3(0.30, 0.42, 0.66), fromNight), vec3(0.50, 0.63, 0.78), toDay);
            float lit = mix(mix(0.08, 0.30, fromNight), 1.0, toDay);
            vec3 c = h >= 0.0 ? mix(skyHorizon, zenith, pow(h, 0.4)) : mix(vec3(0.30, 0.33, 0.36), vec3(0.12, 0.13, 0.14), pow(-h, 0.5)) * lit;
            c += vec3(0.30, 0.36, 0.42) * exp(-abs(h) * 160.0) * 0.55 * lit; // the horizon line
          #else
          // Night colours, and day colours mixed in with the daylight
          vec3 zenith = mix(vec3(0.012, 0.018, 0.040), vec3(0.10, 0.24, 0.50), daylight);
          vec3 skyHorizon = mix(vec3(0.150, 0.200, 0.270), vec3(0.50, 0.63, 0.78), daylight);
          vec3 groundHorizon = mix(vec3(0.105, 0.115, 0.125), vec3(0.30, 0.33, 0.36), daylight);
          vec3 groundDeep = mix(vec3(0.035, 0.040, 0.045), vec3(0.12, 0.13, 0.14), daylight);
          vec3 c = h >= 0.0 ? mix(skyHorizon, zenith, pow(h, 0.4)) : mix(groundHorizon, groundDeep, pow(-h, 0.5));
          c += vec3(0.30, 0.36, 0.42) * exp(-abs(h) * 160.0) * 0.55; // the horizon line
          // Glow around the sun, warmer and wider when it is low (twilight colours near the horizon)
          float toSun = max(dot(dir, normalize(sunDir)), 0.0);
          float low = 1.0 - smoothstep(0.0, 0.35, sunDir.z);
          float near = smoothstep(-0.25, 0.05, sunDir.z); // no glow with the sun far below the horizon
          c += near * (vec3(1.0, 0.85, 0.6) * pow(toSun, 24.0) * 0.6 + vec3(0.9, 0.45, 0.2) * low * pow(toSun, 4.0) * 0.35 * (1.0 - abs(h)));
          #endif
          // Haze: the sky through the way a line of sight has in the layer of haze, short straight up, long towards
          // the horizon, where the sky is the haze itself (as the ground far away is)
          float hazed = 0.0;
          if (hazeDensity > 0.0) {
            float way = h > 0.0 ? min(hazeTop / max(h, 0.0005), 1000.0) : min(hazeBelow / max(-h, 0.0005), 1000.0);
            hazed = 1.0 - exp(-hazeDensity * way);
            c = mix(c, hazeColor, hazed);
          }
          #ifdef REAL_LIGHT
            // The twilight: with the sun near the horizon its light comes the long way through the air, which takes
            // the blue out. Towards the sun the sky above the horizon is orange, deepest at the horizon itself, with
            // pale yellow above it and the blue above that; the band is lower and narrower as the sun sinks, and gone
            // when it is 18° down. It lights the haze too, so it comes after it (a little less through thick haze).
            float tw = smoothstep(-0.33, -0.03, s) * (1.0 - smoothstep(0.03, 0.40, s)) * (1.0 - 0.6 * hazed * hazed);
            float az = 0.5 + 0.5 * dot(normalize(dir.xy + vec2(1e-6, 0.0)), normalize(sunTo.xy + vec2(1e-6, 0.0))); // 1 towards the sun, 0 away
            float towards = pow(az, mix(3.5, 1.3, smoothstep(-0.3, 0.02, s)));
            float reach = mix(0.35, 1.0, smoothstep(-0.3, 0.0, s));
            float up = max(h, 0.0), above = smoothstep(-0.015, 0.0, h);
            vec3 g = mix(c, vec3(0.90, 0.80, 0.66), tw * (0.2 + 0.8 * towards) * exp(-up / (0.17 * reach)) * 0.7);
            g = mix(g, vec3(1.00, 0.62, 0.22), tw * towards * exp(-up / (0.075 * reach)) * 0.9);
            g = mix(g, vec3(0.98, 0.42, 0.10), tw * towards * towards * exp(-up / (0.035 * reach)) * 0.8);
            // Opposite the sun: the pink band above the horizon, over the blue-grey shadow of the Earth
            float away = (1.0 - az) * (1.0 - az) * tw;
            g = mix(g, vec3(0.62, 0.47, 0.55), away * exp(-abs(up - 0.11) / 0.06) * 0.4);
            g = mix(g, vec3(0.20, 0.24, 0.36), away * exp(-up / 0.04) * 0.45);
            c = mix(c, g, above);
            // The glow around the sun itself: white-yellow when it is high, orange when it is low
            float toSun = max(dot(dir, sunTo), 0.0);
            vec3 glow = mix(vec3(1.0, 0.55, 0.25), vec3(1.0, 0.92, 0.75), smoothstep(0.0, 0.3, s));
            c += smoothstep(-0.12, 0.02, s) * glow * (pow(toSun, 64.0) * 0.5 + pow(toSun, 8.0) * 0.12 * (1.0 - abs(h)));
          #endif
          gl_FragColor = vec4(mix(c, vec3(0.0), space), 1.0);
        }`,
    })),
  );
  dome.renderOrder = -20;
  dome.frustumCulled = false;

  skyGroup.add(dome);
}
scene.add(skyGroup);
const sun = new THREE.DirectionalLight(0xffffff, 1.8);
sun.position.set(-1, -1.5, 3);
scene.add(sun);

// The sun at the shown time (Appearance → Sun): a disc with a glow, infinitely far away like the sky, and the
// light from its direction. Without it the light comes from a fixed direction, as before.
const sunGroup = new THREE.Group();
sunGroup.visible = false;
{
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,245,1)');
  g.addColorStop(0.12, 'rgba(255,248,220,1)');
  g.addColorStop(0.2, 'rgba(255,220,150,0.55)');
  g.addColorStop(0.45, 'rgba(255,190,110,0.15)');
  g.addColorStop(1, 'rgba(255,170,90,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const disc = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex, depthWrite: false, fog: false, transparent: true, blending: THREE.AdditiveBlending, // depth-tested: the globe hides it
  }));
  disc.renderOrder = -18; // after the sky and the stars, before everything else
  disc.frustumCulled = false;
  sunGroup.add(disc);
}
scene.add(sunGroup);
const DEFAULT_LIGHT = new THREE.Vector3(-1, -1.5, 3);

// The stars of the Yale Bright Star Catalogue up to magnitude 5, where they are at the shown time (with the sky).
// Like the sky they are infinitely far away (centred on the camera), but not turned with the local horizon:
// their directions are in the scene's frame. Below the horizon they are hidden, except far out in space; by
// day they fade out. Size and brightness follow the magnitude, the colour the star's temperature.
const celestialGroup = new THREE.Group();
celestialGroup.visible = false;
const starUniforms = {
  up: { value: new THREE.Vector3(0, 0, 1) }, space: { value: 0 }, fade: { value: 1 }, pixelRatio: { value: 1 },
  hazeDensity: { value: 0 }, hazeTop: { value: 1.5 }, // the haze of a visibility, as for the sky
};
const starNameLabels = [];

// A small text sprite on the sky: constant angular size, as everything in the camera-centred groups
function makeSkyLabel(text) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const fs = 36;
  ctx.font = `${fs}px system-ui, sans-serif`;
  c.width = Math.ceil(ctx.measureText(text).width) + 8;
  c.height = fs + 10;
  ctx.font = `${fs}px system-ui, sans-serif`;
  ctx.fillStyle = '#b8c8da';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 4, c.height / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthWrite: false, transparent: true, fog: false, opacity: 0.8 }));
  const h = 0.011; // about 0.6° high
  sprite.scale.set((h * c.width) / c.height, h, 1);
  sprite.center.set(-0.08, 0.5); // just right of the star
  sprite.renderOrder = -18;
  return sprite;
}

{
  const n = STARS.length / 4;
  const size = new Float32Array(n), colour = new Float32Array(n * 3);
  // Approximate colour of a star of temperature T (K): red below ~3500 K, white near 6500 K, blue above
  const starColour = (t) => {
    const k = Math.min(Math.max(t, 2500), 30000);
    const r = k < 6600 ? 1 : Math.max(0.62, 1.29 * (k / 6600) ** -0.133);
    const g = k < 6600 ? Math.min(1, 0.39 * Math.log(k / 100) - 0.63) : Math.max(0.72, 1.13 * (k / 6600) ** -0.0755);
    const b = k >= 6600 ? 1 : Math.min(1, 0.54 * Math.log(k / 100 - 10) - 1.2);
    return [r, Math.max(0, g), Math.max(0, b)];
  };
  for (let i = 0; i < n; i++) {
    const mag = STARS[i * 4 + 2];
    size[i] = Math.min(6, Math.max(1.4, 4.6 - 0.75 * mag)); // pixels: Sirius large, magnitude 5 small
    const c = starColour(STARS[i * 4 + 3] * 100), b = Math.min(1, Math.max(0.3, 1.25 - 0.17 * mag));
    colour.set([c[0] * b, c[1] * b, c[2] * b], i * 3);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); // set by updateStars
  geom.setAttribute('size', new THREE.BufferAttribute(size, 1));
  geom.setAttribute('colour', new THREE.BufferAttribute(colour, 3));
  const stars = new THREE.Points(geom, new THREE.ShaderMaterial({
    uniforms: starUniforms,
    transparent: true, // drawn after the opaque scene, depth-tested so the globe hides the stars behind it
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */ `
      attribute float size;
      attribute vec3 colour;
      uniform vec3 up;
      uniform float space, fade, pixelRatio, hazeDensity, hazeTop;
      varying vec3 vColour;
      varying float vAlpha;
      void main() {
        // Above the local horizon, or anywhere far out in space; fading out by day, and behind haze
        float sinE = dot(normalize(position), up);
        float above = max(space, smoothstep(-0.02, 0.03, sinE));
        float clear = hazeDensity > 0.0 ? exp(-hazeDensity * min(hazeTop / max(sinE, 0.0005), 1000.0)) : 1.0;
        vAlpha = above * max(fade, space) * clear;
        vColour = colour;
        gl_PointSize = size * pixelRatio;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vColour;
      varying float vAlpha;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0; // round, soft-edged points
        float a = vAlpha * (1.0 - smoothstep(0.4, 1.0, r));
        if (a < 0.01) discard;
        gl_FragColor = vec4(vColour * a, a);
      }`,
  }));
  stars.renderOrder = -19;
  stars.frustumCulled = false;
  celestialGroup.add(stars);
  // Names of the well-known stars (Star names)
  for (const [i, name] of STAR_NAMES) {
    const label = makeSkyLabel(name);
    label.userData.star = i;
    starNameLabels.push(label);
    celestialGroup.add(label);
  }
}
scene.add(celestialGroup);

// The moon (with the sun): a small sphere lit from the direction of the sun, so its phase is right. Shown about
// 2.5× its real size (0.5°), so it can be seen.
const moonMaterial = new THREE.ShaderMaterial({
  uniforms: { sunDir: { value: new THREE.Vector3(0, 0, 1) }, night: { value: 1 }, clear: { value: 1 } }, // clear: seen through haze
  transparent: true,
  depthWrite: false,
  vertexShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      vNormal = normal; // the moon is not rotated: object normals are scene directions
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    uniform vec3 sunDir;
    uniform float night, clear;
    varying vec3 vNormal;
    void main() {
      float lit = smoothstep(-0.04, 0.06, dot(normalize(vNormal), normalize(sunDir)));
      vec3 c = mix(vec3(0.035, 0.04, 0.05), vec3(0.93, 0.91, 0.86), lit); // the dark part faintly visible (earthshine)
      gl_FragColor = vec4(c, max(lit, night) * clear); // by day the dark part is the blue sky
    }`,
});
const moon = new THREE.Mesh(new THREE.SphereGeometry(0.0115, 32, 16), moonMaterial);
moon.renderOrder = -17;
moon.frustumCulled = false;
sunGroup.add(moon);
const moonState = { dir: null, elevation: null, illuminated: null };
const sunState = { dir: null, elevation: null, azimuth: null };
const fill = new THREE.DirectionalLight(0xffffff, 0.5);
fill.position.set(1, 1.5, -1);
scene.add(fill);

// The colour of the ground, the earth around it and the lines on them is their own colour (the map brightness, the
// plain ground) times the light on them: white, or with Realistic light what the sun and the sky give at the time.
const groundLight = new THREE.Color(1, 1, 1);
// set: gives the material's own colour, e.g. (c) => c.setScalar(0.8)
function groundColour(mat, set) {
  set((mat.userData.own ??= new THREE.Color()));
  mat.color.copy(mat.userData.own).multiply(groundLight);
}

// Everything in dataGroup is in "unscaled" world units; its z scale is the vertical scale.
const dataGroup = new THREE.Group();
const isoGroup = new THREE.Group();
const sliceGroup = new THREE.Group();
const mapGroup = new THREE.Group();
const boxGroup = new THREE.Group();
const volumeGroup = new THREE.Group();
const groundGroup = new THREE.Group();
const gridGroup = new THREE.Group(); // the grid cells in use, see buildGridCells
const earthGroup = new THREE.Group(); // the earth surface around the data, see buildEarth
const streamlines = new Streamlines(4000); // moving with the derived wind, see buildStreamlines
const fogGroup = new THREE.Group(); // fog and mist on the ground, from the model's visibility (see updateFog)
dataGroup.add(isoGroup, sliceGroup, mapGroup, boxGroup, volumeGroup, groundGroup, gridGroup, fogGroup, earthGroup, streamlines.object);
const labelGroup = new THREE.Group(); // kept unscaled so text is not stretched
scene.add(dataGroup, labelGroup);

const sliceUniforms = {
  cmap: { value: makeColormapTexture('turbo') },
  vmin: { value: 0 },
  vmax: { value: 1 },
  opacity: { value: 0.9 },
  interval: { value: 2 },
  showContours: { value: 1 },
  isoCount: { value: 0 },
  isoValues: { value: new Array(MAX_ISO_LINES).fill(0) },
  isoColors: { value: Array.from({ length: MAX_ISO_LINES }, () => new THREE.Vector3(1, 1, 1)) },
};

const sliceMaterial = new THREE.ShaderMaterial({
  uniforms: { ...sliceUniforms, ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog) },
  fog: true,
  side: THREE.DoubleSide,
  transparent: true,
  vertexShader: /* glsl */ `
    attribute float value;
    varying float vValue;
    #include <fog_pars_vertex>
    void main() {
      vValue = value;
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * mvPosition;
      #include <fog_vertex>
    }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D cmap;
    uniform float vmin, vmax, opacity, interval, showContours, isoCount;
    uniform float isoValues[${MAX_ISO_LINES}];
    uniform vec3 isoColors[${MAX_ISO_LINES}];
    varying float vValue;
    #include <fog_pars_fragment>
    void main() {
      if (vValue < -1e29) discard;
      float t = clamp((vValue - vmin) / max(vmax - vmin, 1e-6), 0.0, 1.0);
      vec3 c = texture2D(cmap, vec2(t, 0.5)).rgb;
      float fw = max(fwidth(vValue), 1e-6);
      if (showContours > 0.5 && interval > 0.0) {
        float f = vValue / interval;
        float d = abs(fract(f + 0.5) - 0.5) / max(fwidth(f), 1e-6);
        c = mix(c, vec3(0.05), (1.0 - smoothstep(0.0, 1.0, d)) * 0.5);
      }
      for (int n = 0; n < ${MAX_ISO_LINES}; n++) {
        if (float(n) >= isoCount) break;
        float d = abs(vValue - isoValues[n]) / fw;
        c = mix(c, vec3(0.0), 1.0 - smoothstep(1.5, 2.5, d));
        c = mix(c, isoColors[n], 1.0 - smoothstep(0.5, 1.5, d));
      }
      #ifdef USE_FOG
        // Output is not colour-managed here, so fade towards the sRGB haze colour.
        #ifdef FOG_EXP2
          c = mix(c, pow(fogColor, vec3(1.0 / 2.2)), 1.0 - exp(-fogDensity / gl_FragCoord.w)); // a visibility, see updateHaze
        #else
          c = mix(c, pow(fogColor, vec3(1.0 / 2.2)), smoothstep(fogNear, fogFar, vFogDepth));
        #endif
      #endif
      gl_FragColor = vec4(c, opacity);
    }`,
});

const volumeMaterial = createVolumeMaterial({
  cmap: sliceUniforms.cmap,
  vmin: sliceUniforms.vmin,
  vmax: sliceUniforms.vmax,
  isoValues: sliceUniforms.isoValues,
  isoColors: sliceUniforms.isoColors,
});
const volumeUniforms = volumeMaterial.uniforms;
const isoDepthMaterial = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });

new ResizeObserver(() => {
  const { clientWidth: w, clientHeight: h } = $('view');
  renderer.setSize(w, h, false);
  camera.aspect = w / Math.max(h, 1);
  camera.updateProjectionMatrix();
  requestRender();
}).observe($('view'));

let pickPending = false;
const pointer = new THREE.Vector2();
// Depth haze: linear fog fitted to the scene every frame, so it starts at the front of the data
// and reaches the chosen strength (roughly) at the back, whatever the zoom level.
const haze = new THREE.Fog(0x4a5a6a, 1, 2);
const tmpBox = new THREE.Box3();
const tmpSphere = new THREE.Sphere();

// With a Visibility (view bar; walking, flying or orbiting) the haze is the air's, as on the real Earth: everything fades with its
// distance into the colour of the haze, exp(-3 × distance / visibility) of it left (the meteorological optical
// range: 5% at the visibility). The ground, the KNMI and the earth around the data by the scene's (exponential)
// fog; the volume per sample by its real distance; the sky, the stars, the sun and the moon by the way their line
// of sight has in the layer of haze, the lowest HAZE_TOP_KM: hardly any straight up, all of it towards the
// horizon, where sky and ground meet in the haze. Light by day, dim at night (or light without the sun, as the
// scene is then lit as by day). Otherwise the haze is a depth cue over the data, from its near side to about
// 2 radii / Haze amount behind it.
const HAZE_TOP_KM = 1.5;
const HAZE_DAY = new THREE.Color(0xd3dbe3), HAZE_NIGHT = new THREE.Color(0x5d6a78);
const airFog = new THREE.FogExp2(0xd3dbe3, 0);
const hazeAir = { density: 0, top: HAZE_TOP_KM }; // per km, and km above the eyes; density 0: no visibility set
const hazeShown = new THREE.Color();
// How much shows through the haze along a line of sight, by the sine of its elevation
const hazeClear = (sinE) => (hazeAir.density > 0 ? Math.exp(-hazeAir.density * Math.min(hazeAir.top / Math.max(sinE, 5e-4), 1000)) : 1);
// Visibility "from the model" (see updateFog): the visibility is the model's, where the camera is
const fog = { km: 0, url: null, about: null, fields: new Map(), mesh: null, tex: null, built: null, told: '', shownA: null, shownB: null, shownStep: 0 };
const fogOn = () => $('vcWalkVisibility').value === 'model';
const walkVisibility = () => (fogOn() ? fog.km : Number($('vcWalkVisibility').value)); // km, 0 = off
function updateHaze() {
  const visibility = state.geo ? walkVisibility() : 0;
  hazeAir.density = visibility > 0 ? 3 / visibility : 0;
  let eyeKm = 0;
  if (visibility > 0) {
    eyeKm = Math.max((altitudeOf(camera.position) - groundUnder(camera.position)) / heightStretch(), 0); // above the ground, real
    hazeAir.top = Math.max(HAZE_TOP_KM - eyeKm, 0);
    if (realLight.on) airFog.color.copy(realLight.haze);
    else airFog.color.copy(HAZE_NIGHT).lerp(HAZE_DAY, sunState.dir ? skyDomeMaterial.uniforms.daylight.value : 1);
    // From above the haze only the last part of the way to the ground is in it, and that way is steep: as much
    // shorter as the heights of the scene are stretched (from within the haze you look along the ground)
    const above = THREE.MathUtils.clamp((eyeKm - HAZE_TOP_KM) / (2 * HAZE_TOP_KM), 0, 1);
    airFog.density = hazeAir.density * Math.min(1, HAZE_TOP_KM / Math.max(eyeKm, 1e-6)) * (1 + above * (1 / heightStretch() - 1));
    skyDomeMaterial.uniforms.hazeBelow.value = eyeKm > HAZE_TOP_KM ? HAZE_TOP_KM : 1000;
    hazeShown.copy(airFog.color).convertLinearToSRGB(); // the sky's shader writes colours as shown
    skyDomeMaterial.uniforms.hazeColor.value.set(hazeShown.r, hazeShown.g, hazeShown.b);
  }
  for (const u of [skyDomeMaterial.uniforms, starUniforms]) {
    u.hazeDensity.value = hazeAir.density;
    u.hazeTop.value = hazeAir.top;
  }
  // The earth around the data is normally left out of the haze (its colour would lighten it again); with a
  // visibility it fades too, or it would show sharp beyond the haze at the horizon
  for (const o of earthGroup.children) {
    if (o.isMesh && o.material.fog !== visibility > 0) {
      o.material.fog = visibility > 0;
      o.material.needsUpdate = true;
    }
  }
  volumeUniforms.fogFade.value = visibility > 0 ? 1 : 0;
  if (visibility > 0) {
    // In the volume by the real distance: heights count unstretched (see hazeDistance in volume.js)
    const u = volumeUniforms;
    u.fogEye.value.copy(camera.position);
    upAt(camera.position, u.fogUp.value);
    u.fogStretch.value = heightStretch();
    u.fogTop.value = HAZE_TOP_KM;
    u.fogEyeH.value = eyeKm;
    u.fogGround.value = EARTH_RADIUS + groundUnder(camera.position);
    if (state.volume) u.localToWorld.value = state.volume.mesh.matrixWorld; // the same matrix, kept up to date
    scene.fog = airFog; // scene units are km horizontally
    return;
  }
  scene.fog = $('hazeOn').checked && state.geo ? haze : null;
  if (!scene.fog) return;
  dataBounds(tmpBox).getBoundingSphere(tmpSphere);
  const d = camera.position.distanceTo(tmpSphere.center);
  const strength = Number($('hazeAmount').value);
  haze.near = Math.max(0, d - tmpSphere.radius);
  haze.far = haze.near + (2 * tmpSphere.radius) / Math.max(strength, 0.01);
}

// ---------------------------------------------------------------- keyboard flight
// Flies like a plane. While flying the camera has its own attitude, so it can roll, fly upside down and loop;
// the mouse orbit controls are off meanwhile (they would level the view every frame).
//   W/S  throttle (S slows down, past zero backwards)  ↑/↓  pitch: nose up / down (hold ↑ for a loop)
//   ←/→  roll                                   A/D  rudder (yaw)
//   R    level out: wings level, nose to the horizon, keeping the heading
//   Space stop                                  Shift 2× throttle and top speed
// A banked plane turns by itself, more at speed (a coordinated turn). Rotation rates build up and fade
// smoothly. The mouse hands back to orbiting: the view levels and the orbit point goes to the data ahead.

const flyKeys = new Set();
const FLY_CODES = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyR', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight', 'Space',
]);
const deg = THREE.MathUtils.degToRad;
const FLY = {
  maxSpeed: 0.15, // fraction of the scene extent per second, ×2 with Shift: never fast
  // The throttle starts slowly and builds up: the speed grows by this part of itself per second (so it doubles in
  // under a second), from a start speed that is low near the ground (startSpeed, scene km/s) and higher the higher you are (startPerHeight of the height above the ground, per second)
  growth: 0.9,
  startSpeed: 0.03,
  startPerHeight: 0.15,
  maxPitch: deg(12), // per second: gentle, a full loop in about 30 s
  maxRoll: deg(20), // per second
  maxYaw: deg(12), // per second
  response: 2, // per second: how fast the rotation rates follow the keys, and fade after them (a tap is a small correction)
  turnRate: deg(25), // per second: the coordinated turn at 90° bank, from the start speed on
  levelRate: 1.5, // per second, while R is held
};
// active: the plane has the camera; speed in scene units/s; pitch, roll, yaw: rates in rad/s
const flight = { active: false, speed: 0, pitch: 0, roll: 0, yaw: 0, q: new THREE.Quaternion(), targetDistance: 1 };
const flyClock = new THREE.Clock();
const flyTmp = {
  fwd: new THREE.Vector3(), right: new THREE.Vector3(), bodyUp: new THREE.Vector3(), up: new THREE.Vector3(),
  q: new THREE.Quaternion(), level: new THREE.Quaternion(), euler: new THREE.Euler(0, 0, 0, 'XYZ'), m: new THREE.Matrix4(),
  origin: new THREE.Vector3(), move: new THREE.Vector3(),
};
const flightMoving = () => flight.speed !== 0 || flight.pitch !== 0 || flight.roll !== 0 || flight.yaw !== 0;
const stopFlight = () => { flight.speed = flight.pitch = flight.roll = flight.yaw = 0; };

// The local vertical at the camera: +z, on the globe away from the Earth's centre
function localUp(out) {
  if (!globe) return out.set(0, 0, 1);
  return out.copy(camera.position).sub(skyTmp.centre.fromArray(globe.centre)).normalize();
}

// Fly around (view bar): the camera circles the centre of the data, rising and sinking a little, one turn per
// TOUR.period seconds. While the animation plays it is driven by it: it moves on only while the shown time moves
// forward (not while a time is loading, or when the loop wraps), at the pace of the chosen frame time; without
// an animation it circles in real time. On starting it moves smoothly to
// a distance where all the data is in view (or stays further out) at a moderate elevation; after that, dragging
// and zooming change the circle and it goes on from there.
const TOUR = { period: 120, bob: THREE.MathUtils.degToRad(6), bobPeriod: 40, settle: 3 };
// slow: Fly around slow, a turn in four times as long; still: View from space, the same place to look from (all of
// the data in view, from where you were looking) without circling: the camera goes there and stays
const TOUR_SLOW = 4;
const tour = { active: false, slow: false, still: false, plane: false, ship: false, time: 0, settle: 0, distance: 0, elevation: 0, shown: null };
// Fly around as a plane (Move): the camera flies through the data by itself, like a fast plane on autopilot. Its
// course is a figure of eight over the data area (PLANE.across and PLANE.along of its width and depth), a lap in
// PLANE.period seconds. Its height changes all the time, within what a plane flies: it climbs and descends between
// PLANE.low and PLANE.high of the data's height (two waves of different length over each other, so no two
// stretches are alike: lowest at the start of a lap and a third and two thirds on, highest in between), and once a
// lap it goes slowly up to PLANE.top of it and down again (where the course crosses itself, over the middle of the
// area), above the clouds for a while.
// Fly around as a space ship: the same course in PLANE.shipPace times as long, and in the two stretches before and
// after the middle, where the plane is at its highest, far up: to PLANE.space km of the map (100 km in true scale;
// at least well above the data, where its heights are stretched) and back, for the view from space (some 6% of
// the lap above half of that each time). The nose
// points along the course, a little down (PLANE.nose), and it banks into its turns, more the tighter they are. On
// the globe the same course lies over the curved data. It starts from where the camera is, easing onto the course
// in PLANE.settle seconds. Slow: the same course in TOUR_SLOW times as long, banking less. A flight key takes over from the autopilot as it flies; the mouse goes back to orbiting
// (or looking around).
const PLANE = {
  period: 150, across: 0.36, along: 0.22, low: 0.22, high: 0.58, climbs: 3, ripple: 7, top: 0.84, space: 100, shipPace: 2, settle: 4,
  nose: THREE.MathUtils.degToRad(2), ahead: 0.6, bank: 5, maxBank: THREE.MathUtils.degToRad(40),
  shipNose: THREE.MathUtils.degToRad(10), shipBank: 0.12, // the space ship: looking that far below the horizon, banking that part of the plane's
};
const planeTmp = {
  a: new THREE.Vector3(), b: new THREE.Vector3(), c: new THREE.Vector3(), f1: new THREE.Vector3(), f2: new THREE.Vector3(),
  up: new THREE.Vector3(), left: new THREE.Vector3(), m: new THREE.Matrix4(), o: new THREE.Vector3(), q: new THREE.Quaternion(), place: [],
};
// How many times as long as PLANE.period a lap takes: the plane slow, the space ship
const planePace = () => (tour.ship ? PLANE.shipPace : tour.slow ? TOUR_SLOW : 1);
// Where the plane (or the space ship, see tour.ship) is t seconds into its course, in the scene
function planeAt(t, out) {
  const { px, py, zmin, zmax } = state.geo;
  const th = (2 * Math.PI * t) / PLANE.period;
  const x = (px[0] + px.at(-1)) / 2 + PLANE.across * (px.at(-1) - px[0]) * Math.sin(th);
  const y = (py[0] + py.at(-1)) / 2 + PLANE.along * (py.at(-1) - py[0]) * Math.sin(2 * th);
  // Lowest at the start of a lap and a third and two thirds on, between the climbs; highest where those are
  const wave = 0.5 + 0.5 * (-0.75 * Math.cos(PLANE.climbs * th) + 0.25 * Math.sin(PLANE.ripple * th + 1));
  const usual = PLANE.low + (PLANE.high - PLANE.low) * wave;
  const up = (0.5 - 0.5 * Math.cos(th)) ** 8; // 0 at the start of a lap, 1 half way: the climb above the clouds
  const part = usual + (PLANE.top - usual) * up;
  // Model levels at their height: between the same levels as when they are evenly spaced (most of them are low,
  // where the weather is), not at that part of the height of the highest one
  const g = state.grid, km = g.vmode === 'heights' && g.levelKm;
  const ground = surfaceZ(), stretch = globe ? globe.vscale : vscale();
  const inData = Math.max((km ? lerpArr(km, (km.length - 1) * (1 - part)) * KM_SCALE : zmin + (zmax - zmin) * part) - ground, 0.05 / stretch);
  // The space ship far up, a third of a lap before and after the middle: the heights mixed by their logarithms, so
  // the climb is as calm in its first kilometres as in its last tens
  const far = tour.ship ? Math.max(0.5 + 0.5 * Math.cos(th - Math.PI / 3), 0.5 + 0.5 * Math.cos(th + Math.PI / 3)) ** 16 : 0; // a plane stays in the air
  const space = Math.max(PLANE.space / stretch, 1.6 * (zmax - ground));
  const z = ground + inData ** (1 - far) * space ** far;
  if (globe) return out.fromArray(globe.place(x, y, z, planeTmp.place));
  return out.set(x, y, z * vscale());
}
function planeTour(progress, dt) {
  const slow = planePace(); // Fly around as a plane, slow: the same course in four times as long
  tour.time += progress / slow;
  const { a, b, c, f1, f2, up, left, m, o, q } = planeTmp;
  planeAt(tour.time, a);
  planeAt(tour.time + PLANE.ahead, b);
  planeAt(tour.time + 2 * PLANE.ahead, c);
  f1.subVectors(b, a).normalize();
  f2.subVectors(c, b).normalize();
  upAt(a, up);
  // Banking into the turn: by how fast the course turns (to the left: the left wing down)
  const turn = Math.atan2(left.crossVectors(f1, f2).dot(up), f1.dot(f2)) / (PLANE.ahead * slow); // rad/s, left positive
  // (the space ship an eighth of that, 5° at the most: its view stays level with the Earth's surface)
  const bank = THREE.MathUtils.clamp(Math.atan(turn * PLANE.bank), -PLANE.maxBank, PLANE.maxBank) * (tour.ship ? PLANE.shipBank : 1);
  left.crossVectors(up, f1).normalize();
  // The plane looks along its course, up when it climbs and down when it descends. The space ship looks along the
  // ground under its course whatever it climbs (steeply, to space, where it would look away from the Earth)
  if (tour.ship) f1.addScaledVector(up, -f1.dot(up)).normalize();
  // The nose a little down, for the ground and the clouds below; on the globe as far down as the horizon lies
  // lower from that height (10° from 100 km up). The space ship further down, so the horizon is in the upper part
  // of the view and the Earth fills the rest, at any height
  const dip = globe ? Math.acos(Math.min(1, (EARTH_RADIUS + groundUnder(a)) / a.distanceTo(o.fromArray(globe.centre)))) : 0;
  f1.addScaledVector(up, -Math.tan((tour.ship ? PLANE.shipNose : PLANE.nose) + dip)).normalize();
  up.multiplyScalar(Math.cos(bank)).addScaledVector(left, Math.sin(bank));
  q.setFromRotationMatrix(m.lookAt(o.set(0, 0, 0), f1, up));
  if (tour.settle < 1) {
    // From where the camera was onto the course
    tour.settle = Math.min(1, tour.settle + dt / PLANE.settle);
    const e = tour.settle * tour.settle * (3 - 2 * tour.settle);
    camera.position.lerpVectors(tour.from.p, a, e);
    camera.quaternion.slerpQuaternions(tour.from.q, q, e);
  } else {
    camera.position.copy(a);
    camera.quaternion.copy(q);
  }
  return true;
}


// Seconds of circling since the previous frame: without an animation the real time (dt); while animating the
// shown time that passed, at the pace of the animation (frame time per time step), 0 when it did not move forward
function tourProgress(dt) {
  const t = skyTime(), last = tour.shown;
  tour.shown = t;
  if (!anim.playing) return dt;
  if (last == null || !(t > last)) return 0;
  // The length of the time step being played (runs can go from hourly to 3- or 6-hourly)
  const { ms } = timelineTimes();
  let i = 0;
  while (i < ms.length - 2 && ms[i + 1] <= last) i++;
  const step = ms.length > 1 ? Math.abs(ms[i + 1] - ms[i]) || 3600000 : 3600000;
  return Math.min(((t - last) / step) * (Number($('vcSpeed').value) / 1000), 0.25); // at most a quarter second at once
}
const tourTmp = { off: new THREE.Vector3(), z: new THREE.Vector3(0, 0, 1), center: new THREE.Vector3() };

function startTour(plane = false) {
  if (!state.geo) return;
  stopWalk();
  endFlight();
  if (tour.active) stopTour(); // from the one way of flying around to the other
  leaveLook(); // flying around is around the orbit point
  if (plane) {
    Object.assign(tour, {
      active: true, plane: true, time: 0, settle: 0, shown: null,
      from: { p: camera.position.clone(), q: camera.quaternion.clone() },
    });
    controls.enabled = false; // the plane has its own attitude, as while flying with the keys
    requestRender();
    return;
  }
  // Most of the Earth: spinning around it about its axis, near the equator; otherwise circling the data
  const earth = earthCentred();
  if (earth) setOrbitUp(northAxis());
  const sphere = dataBounds(tmpBox).getBoundingSphere(tmpSphere);
  const fit = earth ? earthFitDistance() : fitDistance(sphere.radius);
  const center = earth ? new THREE.Vector3(...globe.centre) : sphere.center;
  const off = toAxisFrame(tourTmp.off.copy(camera.position).sub(controls.target));
  const r = off.length() || fit;
  const el = Math.asin(THREE.MathUtils.clamp(off.z / r, -1, 1));
  Object.assign(tour, {
    active: true, time: 0, settle: 0, shown: null, earth,
    distance: Math.max(r, fit),
    elevation: earth
      ? THREE.MathUtils.clamp(el, THREE.MathUtils.degToRad(-12), THREE.MathUtils.degToRad(18))
      : THREE.MathUtils.clamp(el, THREE.MathUtils.degToRad(15), THREE.MathUtils.degToRad(45)),
  });
  tourTmp.center.copy(center);
  requestRender();
}

// Distance at which a sphere of radius r around the target is all in view, and the whole Earth with its data
function fitDistance(r) {
  const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  return (r * 1.1) / Math.sin(Math.min(halfFov, Math.atan(Math.tan(halfFov) * camera.aspect)));
}
function earthFitDistance() {
  return fitDistance((EARTH_RADIUS + Math.max(0, state.geo.zmax * globe.vscale)) * 1.25); // with room for the axis
}
// Offsets in a frame with z along the camera's up (the scene's z, or the Earth's axis) and back
const axisQ = new THREE.Quaternion();
const toAxisFrame = (v) => v.applyQuaternion(axisQ.setFromUnitVectors(camera.up, SCENE_Z));
const fromAxisFrame = (v) => v.applyQuaternion(axisQ.setFromUnitVectors(SCENE_Z, camera.up));

function stopTour() {
  const plane = tour.active && tour.plane;
  tour.active = tour.plane = false;
  $('vcTour').checked = false;
  if (plane) handOverToMouse(); // from where the plane is, looking where it flew
}

// Moves the camera along the circle; true while touring (so the view keeps being drawn)
function updateTour(dt) {
  if (!tour.active || flight.active || walk.active || !state.geo) return false;
  const progress = tourProgress(dt);
  if (!progress && tour.settle >= 1) return false; // the animation stands still: so does the camera
  if (tour.plane) return planeTour(progress, dt);
  if (tour.still && tour.settle >= 1) return false; // View from space: there, and staying
  const prevTime = tour.time;
  tour.time += progress;
  const off = toAxisFrame(tourTmp.off.copy(camera.position).sub(controls.target)); // z along the camera's up
  let r = off.length();
  let az = Math.atan2(off.x, off.y), el = Math.asin(THREE.MathUtils.clamp(off.z / r, -1, 1));
  // Settling in: towards the centre of the data, the distance and elevation chosen at the start
  if (tour.settle < 1) {
    tour.settle = Math.min(1, tour.settle + dt / TOUR.settle);
    const k = 1 - Math.exp(-dt * 2.5);
    controls.target.lerp(tourTmp.center, k);
    r += (tour.distance - r) * k;
    el += (tour.elevation - el) * k;
  }
  // Around, and a little up and down
  if (!tour.still) {
    az -= ((2 * Math.PI) / (TOUR.period * (tour.slow ? TOUR_SLOW : 1))) * progress;
    const w = (2 * Math.PI) / TOUR.bobPeriod;
    el += TOUR.bob * (Math.sin(tour.time * w) - Math.sin(prevTime * w));
  }
  el = tour.earth
    ? THREE.MathUtils.clamp(el, THREE.MathUtils.degToRad(-80), THREE.MathUtils.degToRad(80))
    : THREE.MathUtils.clamp(el, THREE.MathUtils.degToRad(2), THREE.MathUtils.degToRad(85));
  off.set(r * Math.cos(el) * Math.sin(az), r * Math.cos(el) * Math.cos(az), r * Math.sin(el));
  camera.position.copy(controls.target).add(fromAxisFrame(off));
  return true;
}

function startFlight() {
  if (flight.active || !state.geo) return;
  // From the autopilot (Fly around as a plane) the keys take over at the speed it flew
  const planeSpeed = tour.plane ? planeTmp.a.distanceTo(planeTmp.b) / (PLANE.ahead * planePace()) : 0;
  if (tour.active) stopTour(); // the keys take over
  leaveLook();
  flight.speed = planeSpeed;
  flight.active = true;
  $('minimapOn').checked = true; // flying yourself: the minimap and the compass come with it, as on foot
  controls.enabled = false;
  flight.q.copy(camera.quaternion);
  flight.targetDistance = Math.max(camera.position.distanceTo(controls.target), state.geo.ext * 0.05);
}

// Back to the mouse: the orbit point goes to where the line of sight passes closest to the centre of the data
// (after flying it would otherwise be far beyond it), and the orbit controls take over, which levels the view
const handoverTmp = { dir: new THREE.Vector3(), center: new THREE.Vector3() };
function endFlight() {
  if (!flight.active) return;
  stopFlight();
  flight.active = false;
  handOverToMouse();
}
// To the mouse, in the way chosen under Move: orbiting (the orbit point goes ahead, see above) or looking around
function handOverToMouse() {
  const { dir, center } = handoverTmp;
  dir.set(0, 0, -1).applyQuaternion(camera.quaternion);
  dataBounds(tmpBox).getCenter(center);
  const along = center.sub(camera.position).dot(dir);
  const distance = along > state.geo.ext * 0.02 ? along : state.geo.ext * 0.3;
  controls.target.copy(camera.position).addScaledVector(dir, distance);
  if (mouseMode === 'look') startLook();
  else controls.enabled = true;
  requestRender();
}

// ---------------------------------------------------------------- looking around
// Look around (Move in the view bar): the other way to use the mouse. The camera stays where it is: dragging turns
// the view, which follows the mouse as in a panorama (and as while walking), and the wheel moves forward and back
// along the line of sight, a part of the height above the ground per notch, so slowly near the ground and fast
// from high up. Dragging with the right button moves you over the ground, as if you drag the ground: sideways, and
// forward and back along your heading; with Shift up and down. Also by the height above the ground per pixel. Orbiting turns the camera around a point far ahead instead, which swings you away from where you
// stood: awkward after walking or flying to a place. The flight keys still fly, and the mouse then looks around
// again. mouseMode: what the mouse does when it has the camera, 'orbit' or 'look'.
let mouseMode = 'orbit';
// wheel per notch, move per pixel: parts of the height (0.003: about as far as the ground under the mouse moves)
const LOOK = { dragRate: deg(0.2), maxPitch: deg(89), wheel: 0.18, move: 0.003 };
// fwd: the heading (horizontal unit vector), pitch: looking up (rad)
const look = { active: false, fwd: new THREE.Vector3(0, 1, 0), pitch: 0, distance: 1, drag: null };
const lookTmp = { up: new THREE.Vector3(), dir: new THREE.Vector3(), m: new THREE.Matrix4(), o: new THREE.Vector3() };

// The view from the heading and pitch, with its top up; the orbit point stays ahead, for when orbiting takes over
function applyLookView() {
  const { up, dir, m, o } = lookTmp;
  upAt(camera.position, up);
  look.fwd.addScaledVector(up, -look.fwd.dot(up)); // horizontal where the camera is now
  if (look.fwd.lengthSq() < 1e-12) look.fwd.set(1, 0, 0).addScaledVector(up, -up.x);
  look.fwd.normalize();
  dir.copy(look.fwd).multiplyScalar(Math.cos(look.pitch)).addScaledVector(up, Math.sin(look.pitch));
  camera.quaternion.setFromRotationMatrix(m.lookAt(o.set(0, 0, 0), dir, up));
  controls.target.copy(camera.position).addScaledVector(dir, look.distance);
  requestRender();
}
// Takes the camera as it is (levelling it: a roll is dropped)
function startLook() {
  if (!state.geo) return;
  const { up, dir } = lookTmp;
  upAt(camera.position, up);
  dir.set(0, 0, -1).applyQuaternion(camera.quaternion);
  look.pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(dir.dot(up), -1, 1)), -LOOK.maxPitch, LOOK.maxPitch);
  look.fwd.copy(dir).addScaledVector(up, -dir.dot(up));
  if (look.fwd.lengthSq() < 1e-6) look.fwd.set(0, 1, 0).applyQuaternion(camera.quaternion).multiplyScalar(dir.dot(up) > 0 ? -1 : 1); // straight up or down: by the top of the view
  look.distance = Math.max(camera.position.distanceTo(controls.target), state.geo.ext * 0.05);
  look.active = true;
  look.drag = null;
  controls.enabled = false;
  applyLookView();
  showKeysHint();
}
// Back to orbiting, around the point ahead
function leaveLook() {
  if (!look.active) return;
  look.active = false;
  look.drag = null;
  controls.enabled = true;
  showKeysHint();
}
canvas.addEventListener('pointerdown', (e) => {
  if (!look.active || (e.button !== 0 && e.button !== 2)) return;
  look.drag = { x: e.clientX, y: e.clientY, move: e.button === 2 }; // left: look, right: move
  try { canvas.setPointerCapture(e.pointerId); } catch { /* e.g. a synthetic event */ }
});
canvas.addEventListener('contextmenu', (e) => { if (look.active || walk.active) e.preventDefault(); }); // the right button moves, or drags the scene
canvas.addEventListener('pointermove', (e) => {
  if (!look.active || !look.drag) return;
  const dx = e.clientX - look.drag.x, dy = e.clientY - look.drag.y;
  look.drag.x = e.clientX;
  look.drag.y = e.clientY;
  const up = upAt(camera.position, lookTmp.up);
  if (look.drag.move) {
    // As if the ground is dragged: to the right moves you left, towards you moves you forward (with Shift: up)
    const height = Math.max(altitudeOf(camera.position) - groundUnder(camera.position), groundClearance());
    const step = LOOK.move * Math.max(height, state.geo.ext * 1e-5);
    const right = lookTmp.dir.crossVectors(look.fwd, up);
    camera.position.addScaledVector(right, -dx * step).addScaledVector(e.shiftKey ? up : look.fwd, dy * step);
    keepAboveGround();
  } else {
    look.fwd.applyAxisAngle(up, dx * LOOK.dragRate);
    look.pitch = THREE.MathUtils.clamp(look.pitch + dy * LOOK.dragRate, -LOOK.maxPitch, LOOK.maxPitch);
  }
  applyLookView();
});
for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, () => { look.drag = null; });
canvas.addEventListener('wheel', (e) => {
  if (!look.active || !state.geo) return;
  e.preventDefault();
  // Forward (wheel up) or back along the line of sight: a part of the height above the ground per notch
  const height = Math.max(altitudeOf(camera.position) - groundUnder(camera.position), groundClearance());
  const notches = THREE.MathUtils.clamp(-e.deltaY / 100, -3, 3);
  const dir = lookTmp.dir.set(0, 0, -1).applyQuaternion(camera.quaternion);
  camera.position.addScaledVector(dir, notches * LOOK.wheel * Math.max(height, state.geo.ext * 1e-5));
  keepAboveGround();
  applyLookView();
}, { passive: false });
// Capture phase: before OrbitControls sees the event, so the same drag or wheel already orbits
for (const type of ['pointerdown', 'wheel']) canvas.addEventListener(type, () => { endFlight(); if (tour.plane) stopTour(); }, { capture: true, passive: true });

const isTyping = (el) => el && (el.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName));
window.addEventListener('keydown', (e) => {
  if (walk.active && e.code === 'Escape' && !isTyping(document.activeElement)) {
    stopWalk();
    return;
  }
  if (!FLY_CODES.has(e.code) || isTyping(document.activeElement) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.code === 'Space') {
    // Space stops the flight (or the walk); it must not also press a focused button such as play
    if (document.activeElement?.tagName === 'BUTTON') document.activeElement.blur();
    if (walk.active) {
      stopWalking();
      flyKeys.add(e.code); // and while held your eyes go up, see walkStep
    } else if (flight.active) stopFlight();
    else flyKeys.add(e.code); // orbiting: Space goes up, see orbitLift
  } else {
    flyKeys.add(e.code);
    if (!walk.active && !e.code.startsWith('Shift')) startFlight(); // while walking the same keys walk
  }
  e.preventDefault(); // arrow keys and space would scroll the panel
});
window.addEventListener('keyup', (e) => flyKeys.delete(e.code));
window.addEventListener('blur', () => flyKeys.clear());
// Clicking the view takes the focus from panel fields, so the flight keys work right away
canvas.addEventListener('pointerdown', () => { if (isTyping(document.activeElement)) document.activeElement.blur(); });

// One step of the plane: throttle, rotation rates, coordinated turn, levelling, then move along the nose
function fly(dt) {
  if (!flight.active || !state.geo) return;
  const k = (code) => (flyKeys.has(code) ? 1 : 0);
  if (!flyKeys.size && !flightMoving()) return;
  const boost = k('ShiftLeft') || k('ShiftRight') ? 2 : 1;
  const ext = state.geo.ext, max = ext * FLY.maxSpeed * boost;
  const throttle = k('KeyW') - k('KeyS');
  // The height above the ground (on the globe above the sphere: looking the ground up there costs too much per frame)
  const height = Math.max(globe ? altitudeOf(camera.position) : camera.position.z - groundUnder(camera.position), 0);
  const startSpeed = Math.min(Math.max(FLY.startSpeed, FLY.startPerHeight * height), max);
  // Past zero the plane flies backwards, up to the same top speed
  if (throttle) flight.speed = THREE.MathUtils.clamp(flight.speed + throttle * Math.max(Math.abs(flight.speed), startSpeed) * FLY.growth * boost * dt, -max, max);
  else if (Math.abs(flight.speed) > max) flight.speed = Math.sign(flight.speed) * (max + (Math.abs(flight.speed) - max) * Math.exp(-dt)); // after Shift: back to the top speed
  // Rates follow the keys smoothly, and fade without them
  const f = 1 - Math.exp(-FLY.response * dt);
  // Like a flight stick: ↑ (pushing forward) puts the nose down, ↓ (pulling back) up
  flight.pitch += ((k('ArrowDown') - k('ArrowUp')) * FLY.maxPitch - flight.pitch) * f;
  flight.roll += ((k('ArrowLeft') - k('ArrowRight')) * FLY.maxRoll - flight.roll) * f;
  flight.yaw += ((k('KeyA') - k('KeyD')) * FLY.maxYaw - flight.yaw) * f;
  for (const key of ['pitch', 'roll', 'yaw']) if (Math.abs(flight[key]) < 1e-4) flight[key] = 0;

  const { fwd, right, up, q, level, euler, m, origin } = flyTmp;
  const att = flight.q;
  // Body rotations, about the camera's own axes: x pitch (nose up), y yaw (nose left), z roll (left wing down)
  att.multiply(q.setFromEuler(euler.set(flight.pitch * dt, flight.yaw * dt, flight.roll * dt)));
  // Coordinated turn: a banked plane turns towards the lower wing, more at speed; not when stopped, and the
  // other way when flying backwards, like a car reversing
  localUp(up);
  right.set(1, 0, 0).applyQuaternion(att);
  const sinBank = -right.dot(up); // > 0: right wing down
  const turn = FLY.turnRate * sinBank * THREE.MathUtils.clamp(flight.speed / startSpeed, -1, 1); // in full from the start speed
  if (turn) att.premultiply(q.setFromAxisAngle(up, -turn * dt));
  // R: level out, wings level and nose to the horizon, keeping the heading
  if (k('KeyR')) {
    fwd.set(0, 0, -1).applyQuaternion(att);
    fwd.addScaledVector(up, -fwd.dot(up)); // the heading in the horizontal plane
    if (fwd.lengthSq() < 1e-6) {
      // Straight up or down: level out towards where the top of the plane points
      fwd.set(0, 1, 0).applyQuaternion(att);
      fwd.addScaledVector(up, -fwd.dot(up));
    }
    level.setFromRotationMatrix(m.lookAt(origin.set(0, 0, 0), fwd.normalize(), up));
    att.slerp(level, 1 - Math.exp(-FLY.levelRate * dt));
  }
  att.normalize();
  camera.quaternion.copy(att);
  fwd.set(0, 0, -1).applyQuaternion(att);
  camera.position.addScaledVector(fwd, flight.speed * dt);
  controls.target.copy(camera.position).addScaledVector(fwd, flight.targetDistance); // for when the mouse takes over
}

// ---------------------------------------------------------------- walking
// Walk (view bar): over the Earth's surface like a person instead of flying. The eyes are 5 m above the ground
// (Height beside it: from a person's 1.7 m up to 1 km), the head stays upright and
// the pace is set beside it (Pace: a car's 100 km/h by default; Shift goes three times as fast). The walker and the
// pace are in true scale, on the map's km: the vertical scale stretches the heights of the data, not you.
// On the globe the ground curves away
// with the Earth. The ground is the map under the data, and outside it the earth surface around the data. These
// are normally drawn well below the data and below each other; while walking they lie at the bottom of the data, a
// hair apart (see walkLayers), so the map is under your feet, not a cliff above you. The labels along the box are
// a quarter of their size meanwhile.
//   W/S  forward / back       A/D  step left / right     ←/→  turn          ↑/↓  look up / down
//   R    look straight ahead  Shift  3× the pace         Space stop         Esc  stop walking
//   Space held: your eyes go up   Shift held while standing still: down (see setWalkEye)
//   drag with the mouse: look around (the view follows the mouse, as in a panorama)
// Switching it on glides down to De Bilt (the Netherlands), facing the KNMI tower with its white radar dome and the
// KNMI buildings, which stand there as a reference for size (see knmiTower); switching it off leaves you where you
// are: the mouse orbits from there, and the keys fly on from there.
const WALK = {
  run: 3,
  response: 6, // per second: how fast the pace and turning follow the keys, and fade after them
  turnRate: deg(60), // per second
  lookRate: deg(45), // per second
  dragRate: deg(0.2), // per pixel dragged
  mouseRate: deg(0.12), // per pixel the captured mouse moves
  maxPitch: deg(85),
  startPitch: deg(5), // a little above the horizon, where the clouds are
  landTime: 2.5, // seconds of gliding down
  fallRate: 3, // per second: towards a new eye height, or the ground
  startSouth: 350, // m south of the KNMI tower in De Bilt, facing it (see walkLandingPoint)
  labelScale: 1 / 4, // the labels along the box while walking
};
// fwd: the heading (horizontal unit vector); pitch: looking up (rad); pace, side: speeds in scene km/s; turn, look:
// rates in rad/s; landing: the glide down while it lasts; before: the view to go back to
const walk = { active: false, fwd: new THREE.Vector3(), pitch: 0, pace: 0, side: 0, turn: 0, look: 0, falling: false, landing: null, before: null, drag: null, held: false };
const walkTmp = {
  up: new THREE.Vector3(), right: new THREE.Vector3(), dir: new THREE.Vector3(), c: new THREE.Vector3(), p: new THREE.Vector3(),
  m: new THREE.Matrix4(), o: new THREE.Vector3(), q: new THREE.Quaternion(),
};
// Scene units per km of height of the data: the map's km (KM_SCALE), times the vertical scale. The height of the
// KNMI is stretched with it (see placeKnmiTower); the walker and the pace are not: they have their true size on the
// map, whatever the vertical scale.
const heightStretch = () => KM_SCALE * (globe ? globe.vscale : vscale());
const eyeKm = () => Number($('vcWalkHeight').value) / 1000; // Height in the view bar (m), as for a person
const walkEye = eyeKm; // in scene units: the map's km
// Another eye height than the choices of Height, as the keys set it while walking (see walkStep): from a person's
// 1.7 m up to 20 km, above the clouds. It is a choice of its own in the menu, which shows it.
const WALK_EYE_KM = [0.0017, 20];
function setWalkEye(km) {
  const m = THREE.MathUtils.clamp(km, ...WALK_EYE_KM) * 1000, menu = $('vcWalkHeight');
  let own = menu.querySelector('option[data-keys]');
  if (!own) {
    own = document.createElement('option');
    own.dataset.keys = '1';
    menu.append(own);
  }
  own.value = String(+m.toPrecision(6));
  own.textContent = m < 1000 ? `${m.toFixed(m < 10 ? 1 : 0)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
  menu.value = own.value;
  walk.falling = true; // rises or sinks to it
  requestRender();
}
const fmtPace = (kmh) => (kmh >= 3600 ? `${fmt(kmh / 3600, kmh < 36000 ? 1 : 0)} km/s` : `${fmt(kmh, kmh < 10 ? 1 : 0)} km/h`);
const walkMoving = () => !!walk.landing || walk.falling || walk.pace !== 0 || walk.side !== 0 || walk.turn !== 0 || walk.look !== 0;
const stopWalking = () => { walk.pace = walk.side = walk.turn = walk.look = 0; };

// The vertical at a point: +z, on the globe away from the Earth's centre
function upAt(p, out) {
  return globe ? out.copy(p).sub(walkTmp.c.fromArray(globe.centre)).normalize() : out.set(0, 0, 1);
}
// Height of a point: its z, on the globe above the sphere
function altitudeOf(p) {
  return globe ? p.distanceTo(walkTmp.c.fromArray(globe.centre)) - EARTH_RADIUS : p.z;
}
// Puts p at a height along its vertical
function setAltitude(p, h) {
  if (!globe) { p.z = h; return p; }
  const c = walkTmp.c.fromArray(globe.centre);
  return p.sub(c).setLength(EARTH_RADIUS + h).add(c);
}
// The gap between the layers while walking, in scene units: far below the eyes
const walkGap = () => 0.00025; // 25 cm, whatever the eye height

// While walking: the borders at the bottom of the data, the map under the data a hair below them and the earth
// around it a hair below that (normally they are drawn well apart: see buildBorders, buildGround, buildEarth), and
// the labels along the box small. Flat by moving the groups up, on the globe by scaling them about the Earth's
// centre. Called every walking frame, as these are rebuilt with a new area or vertical scale; off puts them back.
let layersLifted = false; // walkLayers(true) laid them at the bottom of the data
// The height of the surface (the map under the data and the earth around it), in unscaled scene units. Levels at
// their own height (see placedByHeight): 0 m, or the lowest of the data where that is below it (pressures above
// 1013 hPa have a negative ISA altitude). Evenly spaced model levels have no heights: the lowest level.
function surfaceZ() {
  const zmin = state.geo?.zmin ?? 0;
  return state.grid && placedByHeight(state.grid) ? Math.min(0, zmin) : zmin;
}
// The map, the ground and the earth laid at the surface, not well below the data as they are built: while walking
// (and after it), and always for levels at their own height, so a cloud at 500 m is 500 m above the map
const surfaceLaid = () => layersLifted || (!!state.geo && !!state.grid && placedByHeight(state.grid));
// On the globe, the height above the ground (scene units) below which the map and the Earth have the fine grid
// (see walkGrid); from higher up the whole Earth is in view, and they are as they are built
const GLOBE_GRID_BELOW = 200;
function walkLayers(on) {
  layersLifted = on && !!state.geo;
  const laid = surfaceLaid(); // also without walking: for levels at their own height
  const s = globe ? globe.vscale : vscale(), zmin = state.geo?.zmin ?? 0;
  const level = surfaceZ() * s - walkGap(); // of the ground you walk on: the map under the data
  const height = laid ? Math.max(altitudeOf(camera.position) - level, 0) : 0;
  // How far the borders are above the map and the earth below it. Flat: a hair, and the order of drawing does the
  // rest (below). On the globe that order cannot be used (the Earth beyond the horizon would be drawn over the
  // ground nearby), so the depth has to tell them apart: a quarter of the eye height at ground level, and 0.4% of
  // the height from higher up, where the depth is coarser.
  // Flat and not walking the depth tells them apart too, as on the globe: seen from all sides, also from below
  const byOrder = layersLifted && !globe;
  const apart = byOrder ? walkGap() : Math.max(0.25 * walkEye(), 0.004 * height);
  // The grid cells on the ground (between the map under the data and the borders) come along, also on foot; the
  // cells on the walls stay with the data (see buildGridCells)
  const cells = gridGroup.children.find((o) => o.userData.ground);
  for (const [group, below, to] of [[mapGroup, 0.002, level + (byOrder ? walkGap() : apart / 2)], [fogGroup, FOG_BELOW, level + (byOrder ? walkGap() * 0.75 : apart * 0.4)], [cells, 0.0022, level + (byOrder ? walkGap() / 2 : apart / 4)], [groundGroup, 0.003, level], [earthGroup, 0.006, level - apart]]) {
    if (!group) continue; // no grid cells
    if (!laid || !state.geo) {
      group.position.set(0, 0, 0);
      group.scale.set(1, 1, 1);
    } else {
      const from = (zmin - layerSize() * below) * s;
      if (globe) {
        const k = (EARTH_RADIUS + to) / (EARTH_RADIUS + from);
        group.scale.setScalar(k);
        group.position.fromArray(globe.centre).multiplyScalar(1 - k);
      } else {
        group.scale.set(1, 1, 1);
        group.position.set(0, 0, (to - from) / s); // inside dataGroup, whose z is scaled
      }
    }
    group.updateMatrixWorld(true);
  }
  // Flat: drawn in this order, the earth without writing its depth: the layers are a hair apart, less than the
  // depth can tell at a distance, so by depth alone the earth would show through the map on it. The borders
  // without a depth test.
  for (const [group, order] of [[earthGroup, -3], [groundGroup, -2], [mapGroup, -1]]) {
    for (const o of group.children) {
      o.renderOrder = byOrder ? order : 0;
      if (group === earthGroup && o.isMesh) o.material.depthWrite = !byOrder;
      if (group === mapGroup && o.material) o.material.depthTest = !byOrder;
    }
  }
  // The degree lines of the earth are hidden: they are drawn below the map (on the globe above it)
  // Not walking, with the layers at the surface: on the globe they go to the height of the borders (they are built
  // well above the earth, which would be above the ground now); flat they are in the earth's plane
  const linesUp = laid && !layersLifted && !!globe;
  for (const o of earthGroup.children) {
    if (!o.isLineSegments) continue;
    o.visible = !on;
    if (linesUp) {
      const built = (zmin - layerSize() * 0.0025) * s, earthBuilt = (zmin - layerSize() * 0.006) * s;
      const k = ((EARTH_RADIUS + level + apart / 2) / (EARTH_RADIUS + built)) / ((EARTH_RADIUS + level - apart) / (EARTH_RADIUS + earthBuilt));
      o.scale.setScalar(k);
      o.position.fromArray(globe.centre).multiplyScalar(1 - k);
    } else {
      o.scale.setScalar(1);
      o.position.set(0, 0, 0);
    }
    o.updateMatrixWorld(true);
  }
  const fine = layersLifted && (!globe || height < GLOBE_GRID_BELOW);
  axisGroup.visible = !fine; // the Earth's axis and its N and S: not from the ground (the labels show through it)
  groundLines.on.value = fine && $('groundGridOn').checked ? groundLines.light : 0;
  groundLines.height.value = height;
  for (const group of [groundGroup, earthGroup]) {
    const mesh = group.children.find((o) => o.isMesh);
    if (!mesh) continue;
    walkGrid(mesh, fine, height);
    if (fine) addGroundLines(mesh.material);
  }
  // Their depth offset without the slope part: seen from eye height nearly edge-on, that part pushes them beyond the
  // far plane, and they would not be drawn at all. The constant part keeps the earth behind the map.
  for (const group of [groundGroup, earthGroup]) {
    for (const o of group.children) {
      const m = o.material;
      if (!m?.polygonOffset) continue;
      m.userData.offsetFactor ??= m.polygonOffsetFactor;
      m.polygonOffsetFactor = on ? 0 : m.userData.offsetFactor;
    }
  }
  placeKnmiTower(laid);
}
// The labels along the box: smaller while flying around by itself (a third: the box is the whole view there, and
// its labels with it) and while walking (a quarter, and after it while the ground is still laid for it). Every
// frame: the labels are made again with a new area or vertical scale.
const TOUR_LABEL_SCALE = 1 / 3;
function sizeLabels() {
  const k = tour.active && !tour.still ? TOUR_LABEL_SCALE : layersLifted ? WALK.labelScale : 1;
  for (const label of labelGroup.children) {
    const base = (label.userData.baseScale ??= label.scale.clone());
    if (label.userData.sized !== k) {
      label.userData.sized = k;
      label.scale.copy(base).multiplyScalar(k);
    }
  }
}

// The KNMI tower in De Bilt with its white radar dome, a reference for size while walking: the antenna, in the
// centre of the dome, about 44 m up, the dome about 7 m across. In metres, at its true size on the map
// (KNMI_SCALE scene units per metre: the map's km): its footprint always, and at vertical scale ×1 its height and
// so its shape too. The vertical scale stretches its height as it does the heights of the data, so its top is
// always as high as data at 44 m (at ×50 the tower stands 2.2 km of the map tall on its true footprint).
// In the scene's own frame, not in dataGroup.
const KNMI_SCALE = 0.001; // scene units per metre
const KNMI_TOWER = { lon: 5.1783, lat: 52.1017 };
const KNMI_ROSE_RADIUS = 300; // m, of the compass rose around its foot
const knmiTower = (() => {
  const group = new THREE.Group();
  const concrete = new THREE.MeshLambertMaterial({ color: 0xcfcac0 });
  const dome = new THREE.MeshLambertMaterial({ color: 0xf4f6f8 });
  const railing = new THREE.MeshLambertMaterial({ color: 0x4f5660, side: THREE.DoubleSide });
  const upright = (geom) => geom.rotateX(Math.PI / 2); // three.js cylinders stand along y, the scene's up is z
  const part = (geom, mat, z) => {
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.z = z;
    group.add(mesh);
  };
  part(upright(new THREE.CylinderGeometry(2.2, 2.6, 39, 32)), concrete, 19.5); // the shaft, up to 39 m
  part(upright(new THREE.CylinderGeometry(4.2, 4.2, 0.5, 40)), concrete, 39.25); // the gallery around the top
  part(upright(new THREE.CylinderGeometry(4.2, 4.2, 1.1, 40, 1, true)), railing, 40.05); // its railing
  part(new THREE.SphereGeometry(3.6, 48, 32), dome, 43.6); // the dome around the antenna at 44 m
  // The KNMI buildings around it, low poly from the 3D BAG (see knmibuildings.js): roofs and walls
  group.add(knmiBuildingMesh('roofs', 0x6f5d55), knmiBuildingMesh('walls', 0xd8ccb8));
  // A line straight up through the tower, as the one through the Earth's axis, to find it from afar: 10 km up
  const line = new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 10000], 3)),
    new THREE.LineBasicMaterial({ color: 0xb8c8da, transparent: true, opacity: 0.55, fog: false }),
  );
  line.frustumCulled = false;
  // A compass rose on the ground around its foot (see compassRoseTexture), true north up: 300 m in radius, a hand
  // above the ground. Drawn after the ground and without writing its depth; the constant depth offset keeps it in
  // front of the ground from far away too (no slope part: seen edge-on that would bring it in front of the walls
  // standing on it).
  const rose = new THREE.Mesh(new THREE.PlaneGeometry(2 * KNMI_ROSE_RADIUS, 2 * KNMI_ROSE_RADIUS), new THREE.MeshBasicMaterial({
    map: compassRoseTexture(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: 0, polygonOffsetUnits: -8,
  }));
  rose.position.z = 0.3;
  rose.renderOrder = 2;
  group.userData.rose = rose; // its colour follows the light on the ground
  group.add(line, rose);
  group.visible = false;
  scene.add(group);
  return group;
})();

// The compass rose under the KNMI tower: the 32 points of the compass as a star (the four winds long, with a red
// tip to the north, the four between them shorter, then eight and sixteen shorter still), each in a light and a
// dark half; rings with a mark per degree, longer every 5 and 10; the degrees every 30; and the letters of the
// eight winds. Drawn once, on a canvas.
function compassRoseTexture() {
  const D = Math.PI / 180; // (drawn while this file is still being set up: before DEG is there)
  const size = 2048, c = size / 2, R = size * 0.49;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const light = 'rgba(244, 240, 228, 0.95)', dark = 'rgba(38, 50, 68, 0.9)', red = 'rgba(214, 72, 62, 0.95)', soft = 'rgba(244, 240, 228, 0.16)';
  // From the centre: a compass bearing (degrees clockwise from north, which is up) and a part of the radius
  const at = (bearing, r) => [c + R * r * Math.sin(bearing * D), c - R * r * Math.cos(bearing * D)];
  const path = (points) => {
    ctx.beginPath();
    points.forEach(([x, y], n) => (n ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
  };
  // The disc it lies on, and its rings
  ctx.fillStyle = 'rgba(20, 28, 40, 0.42)';
  ctx.beginPath();
  ctx.arc(c, c, R, 0, 2 * Math.PI);
  ctx.fill();
  ctx.fillStyle = soft;
  ctx.beginPath();
  ctx.arc(c, c, R * 0.3, 0, 2 * Math.PI);
  ctx.fill();
  ctx.strokeStyle = light;
  for (const [r, w] of [[1, 6], [0.905, 2.5], [0.76, 2.5], [0.3, 2], [0.07, 3]]) {
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.arc(c, c, R * r - w / 2, 0, 2 * Math.PI);
    ctx.stroke();
  }
  // A mark per degree
  for (let d = 0; d < 360; d++) {
    const inner = d % 10 === 0 ? 0.915 : d % 5 === 0 ? 0.94 : 0.962;
    ctx.lineWidth = d % 10 === 0 ? 4 : d % 5 === 0 ? 3 : 1.6;
    ctx.beginPath();
    ctx.moveTo(...at(d, inner));
    ctx.lineTo(...at(d, 0.993));
    ctx.stroke();
  }
  // The star: a point per wind, its left half light and its right half dark, the shorter ones first (under)
  const point = (bearing, length, spread, base, tip = null) => {
    const top = at(bearing, length), centre = [c, c];
    path([centre, at(bearing - spread, base), top]);
    ctx.fillStyle = light;
    ctx.fill();
    path([centre, at(bearing + spread, base), top]);
    ctx.fillStyle = tip ?? dark;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = dark;
    path([centre, at(bearing - spread, base), top, at(bearing + spread, base)]);
    ctx.stroke();
  };
  for (let b = 11.25; b < 360; b += 22.5) point(b, 0.4, 11.25, 0.2);
  for (let b = 22.5; b < 360; b += 45) point(b, 0.52, 22.5, 0.17);
  for (let b = 45; b < 360; b += 90) point(b, 0.66, 45, 0.15);
  for (const b of [90, 180, 270, 0]) point(b, 0.9, 45, 0.15, b === 0 ? red : null);
  // The winds, and the degrees every 30 between them: upright as seen from the centre
  const text = (label, bearing, r, px, colour, weight = 600) => {
    const [x, y] = at(bearing, r);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(bearing * D);
    ctx.font = `${weight} ${px}px Georgia, 'Times New Roman', serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = px * 0.14;
    ctx.strokeStyle = 'rgba(20, 28, 40, 0.9)';
    ctx.strokeText(label, 0, 0);
    ctx.fillStyle = colour;
    ctx.fillText(label, 0, 0);
    ctx.restore();
  };
  for (let d = 0; d < 360; d += 10) if (d % 90 !== 0) text(String(d), d, 0.86, d % 30 === 0 ? 40 : 26, light, 500);
  for (const [label, b] of [['NE', 45], ['SE', 135], ['SW', 225], ['NW', 315]]) text(label, b, 0.71, 54, light);
  for (const [label, b] of [['E', 90], ['S', 180], ['W', 270]]) text(label, b, 0.835, 104, light, 700);
  text('N', 0, 0.83, 124, red, 700);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy(); // it is seen nearly edge-on from the ground
  return tex;
}
const knmiTowerPlaced = { geo: null, globe: null, s: 0, walking: false };

// One mesh of all roofs or all walls of the KNMI buildings: every surface triangulated in its own plane (its
// outline and holes), flat shaded
function knmiBuildingMesh(kind, color) {
  const pos = [], n = new THREE.Vector3();
  for (const building of KNMI_BUILDINGS) {
    for (const rings of building[kind]) {
      const pts = rings.map((r) => Array.from({ length: r.length / 3 }, (_, i) => new THREE.Vector3(r[3 * i], r[3 * i + 1], r[3 * i + 2])));
      // Its plane's normal (Newell), and the two axes most across it to lay it flat
      n.set(0, 0, 0);
      const outer = pts[0];
      for (let i = 0; i < outer.length; i++) {
        const p = outer[i], q = outer[(i + 1) % outer.length];
        n.x += (p.y - q.y) * (p.z + q.z);
        n.y += (p.z - q.z) * (p.x + q.x);
        n.z += (p.x - q.x) * (p.y + q.y);
      }
      const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
      const [u, v] = az >= ax && az >= ay ? ['x', 'y'] : ax >= ay ? ['y', 'z'] : ['x', 'z'];
      const flat = (ring) => ring.map((p) => new THREE.Vector2(p[u], p[v]));
      const all = pts.flat();
      for (const [i, j, k] of THREE.ShapeUtils.triangulateShape(flat(outer), pts.slice(1).map(flat))) {
        for (const m of [i, j, k]) pos.push(all[m].x, all[m].y, all[m].z);
      }
    }
  }
  const geom = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geom.computeVertexNormals(); // not indexed: one normal per triangle
  return new THREE.Mesh(geom, new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }));
}

// The scene point of a lon/lat at height 0 (before the ground is looked up)
function sceneAtLonLat(lon, lat, out = new THREE.Vector3()) {
  if (globe) return out.fromArray(globe.placeLonLat(lon, lat, 0));
  const { lon0, lat0, kx, ky } = state.geo, proj = state.grid.proj;
  const [gx, gy] = proj ? proj.toRot(lon, lat) : [lon, lat]; // grid coordinates: lon/lat, rotated or in km
  return out.set((gx - lon0) * kx, (gy - lat0) * ky, 0);
}

// The point on the ground at a lon/lat (as walkLayers lays the ground)
function groundPointAt(lon, lat, out = new THREE.Vector3()) {
  return setAltitude(sceneAtLonLat(lon, lat, out), groundUnder(out));
}

// Shown with KNMI De Bilt (Appearance), always, as a reference for size; placed on the ground as it is while walking
// or not (walking: whether the layers are lifted to the bottom of the data, see walkLayers)
function placeKnmiTower(walking = surfaceLaid()) {
  knmiTower.visible = $('knmiOn').checked && !!state.geo;
  if (!knmiTower.visible) return;
  const s = globe ? globe.vscale : vscale(), placed = knmiTowerPlaced;
  if (placed.geo === state.geo && placed.globe === globe && placed.s === s && placed.walking === walking) return; // where it is
  Object.assign(placed, { geo: state.geo, globe, s, walking });
  const { lon, lat } = KNMI_TOWER, p = groundPointAt(lon, lat, knmiTower.position);
  // Its x east and y north (the scene's axes can be turned: a rotated pole grid, the globe), z up
  const up = upAt(p, walkTmp.up), o = sceneAtLonLat(lon, lat, walkTmp.o);
  const east = sceneAtLonLat(lon + 0.01, lat, walkTmp.right).sub(o), north = sceneAtLonLat(lon, lat + 0.01, walkTmp.dir).sub(o);
  north.addScaledVector(up, -north.dot(up)).normalize();
  east.crossVectors(north, up); // exactly across north and up
  knmiTower.quaternion.setFromRotationMatrix(walkTmp.m.makeBasis(east, north, up));
  // Metres → scene units: its true size on the map; its height stretched by the vertical scale, as the heights of
  // the data are, so its top stays as high as data at 44 m
  knmiTower.scale.set(KNMI_SCALE, KNMI_SCALE, KNMI_SCALE * s);
}

// Lines on the ground while walking (flat scene), for a sense of distance: every 100 m, 1 km, 10 km and 100 km over
// the map (the scene's x and y), the wider apart the bolder. Drawn in the shader of the map under the data and of
// the earth around it, thin (a pixel at the most, at any distance) and blue, unlike the grid cells of the data; each kind fades out where its lines come closer
// than a few pixels, so towards the horizon the finer ones go first. Under the haze like the ground itself.
// Appearance → Ground grid switches them off.
// The higher the eyes, the fewer: each kind is gone when the eyes are higher above the ground than its lines are
// apart (fading from a third of that), so from 5 m all show, from 200 m those of 10 and 100 km, from far up none.
// on: 0 without the lines, otherwise how light they are (1, or less in the dark with Realistic light, see light);
// height: the eyes above the ground, scene units
const groundLines = { on: { value: 0 }, height: { value: 0 }, light: 1 };
function addGroundLines(mat) {
  if (mat.userData.groundLines) return;
  mat.userData.groundLines = true;
  // With what the material already does to its shader (the night side on the globe, see addNightShading)
  const before = mat.onBeforeCompile, keyBefore = mat.customProgramCacheKey?.() ?? '';
  mat.customProgramCacheKey = () => `${keyBefore}+ground-lines`;
  mat.onBeforeCompile = (shader, renderer) => {
    before?.call(mat, shader, renderer);
    shader.uniforms.groundLinesOn = groundLines.on;
    shader.uniforms.groundLinesHeight = groundLines.height;
    // groundXY: the flat scene's x and y of each corner of the fine grid (see walkGrid), also on the globe
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 groundXY;\nvarying vec2 vGroundXY;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvGroundXY = groundXY;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
        uniform float groundLinesOn, groundLinesHeight;
        varying vec2 vGroundXY;
        // Lines every spacing km: 1 on a line, fading to 0 within a pixel of it (thin: a pixel wide at the most), and
        // where they get dense
        float groundLine(float spacing) {
          vec2 q = vGroundXY / spacing;
          vec2 perPixel = max(fwidth(q), vec2(1e-7)); // spacings per pixel, along x and along y
          vec2 pixels = abs(fract(q - 0.5) - 0.5) / perPixel; // from the nearest line
          vec2 line = (1.0 - smoothstep(0.0, 1.0, pixels)) * (1.0 - smoothstep(0.08, 0.3, perPixel));
          return max(line.x, line.y) * (1.0 - smoothstep(0.35, 1.2, groundLinesHeight / spacing)); // fewer from higher up
        }`)
      .replace('#include <opaque_fragment>', /* glsl */ `#include <opaque_fragment>
        if (groundLinesOn > 0.0) {
          // Blue, so they are told apart from the grid cells of the data (grey, see buildGridCells); thin lines need
          // more of their colour to show
          float lines = max(max(0.22 * groundLine(0.1), 0.32 * groundLine(1.0)), max(0.44 * groundLine(10.0), 0.58 * groundLine(100.0)));
          gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(0.25, 0.6, 1.0) * groundLinesOn, lines);
        }`);
  };
  mat.needsUpdate = true;
}

// While walking on the flat scene the map under the data and the earth around it, each two triangles of thousands
// of km, get a grid that follows you: fine at your feet (half the eye height) and 1.4× coarser with every step
// away, out to their edges. Across triangles that large the graphics card cannot tell the depth and the distance
// of the ground at your feet (it comes out km wrong: the wrong layer on top, the ground near you lost in the
// haze of a visibility); across small ones it can. The texture stays where it is. Off: the two triangles again.
const WALK_GRID_N = 40, WALK_GRID_GROWTH = 1.4;
// The same on the globe (see GLOBE_GRID_BELOW), where the map under the data is a grid of 96×96 and the Earth one of
// 256×128 pieces of tens to hundreds of km: their fine grid is laid in the flat scene's x and y, or in lon and lat,
// and placed on the globe (mesh.userData.regrid says how, see buildGround and buildGlobeEarth); the corners are
// kept relative to the one under you, where the mesh is put, as numbers of thousands of km are only exact to
// decimetres on the graphics card. From higher up the finest step grows with the height.
function flatRegrid(mesh, geometry) {
  const { width: w, height: h } = geometry.parameters ?? {};
  if (!w || !h) return null;
  return {
    x0: -w / 2, x1: w / 2, y0: -h / 2, y1: h / 2, key: 'flat', inPlace: true,
    at: (r) => {
      const p = mesh.worldToLocal(walkTmp.o.copy(camera.position));
      return [p.x, p.y, r, r];
    },
    place: (x, y, out) => { out[0] = x; out[1] = y; out[2] = 0; },
    uv: (x, y, out) => { out[0] = x / w + 0.5; out[1] = y / h + 0.5; },
    xy: (x, y, out) => { out[0] = x + mesh.position.x; out[1] = y + mesh.position.y; },
  };
}
function walkGrid(mesh, on, height = 0) {
  const ud = mesh.userData;
  if (!on) {
    if (ud.flat) {
      mesh.geometry.dispose();
      mesh.geometry = ud.flat;
      mesh.frustumCulled = ud.flatCulled;
      if (ud.regrid) mesh.position.set(0, 0, 0);
      mesh.updateMatrixWorld(true);
      ud.flat = ud.gridAt = null;
    }
    return;
  }
  const info = ud.regrid ?? flatRegrid(mesh, ud.flat ?? mesh.geometry);
  if (!info) return;
  const m = 2 * WALK_GRID_N + 1;
  if (!ud.flat) {
    ud.flat = mesh.geometry;
    ud.flatCulled = mesh.frustumCulled;
    ud.gridAt = null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m * m * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(m * m * 2), 2));
    g.setAttribute('groundXY', new THREE.BufferAttribute(new Float32Array(m * m * 2), 2)); // for the lines on the ground
    const index = [];
    for (let j = 0; j < m - 1; j++) {
      for (let i = 0; i < m - 1; i++) {
        const a = j * m + i;
        index.push(a, a + 1, a + m + 1, a, a + m + 1, a + m);
      }
    }
    g.setIndex(index);
    mesh.geometry = g;
    mesh.frustumCulled = false; // it changes as you move, and is all around you
  }
  // The finest step: half the eye height, a whole number of growth steps more from higher up
  const base = walkEye() * 0.5;
  const r = base * WALK_GRID_GROWTH ** Math.max(0, Math.floor(Math.log(Math.max(height * 0.05, base) / base) / Math.log(WALK_GRID_GROWTH)));
  const [cx, cy, rx, ry] = info.at(r);
  // Laid again when you have moved a third of the finest step (or it, or the globe, changed)
  const last = ud.gridAt;
  if (last && last.r === r && last.key === info.key && Math.abs(cx - last.x) < rx * 0.3 && Math.abs(cy - last.y) < ry * 0.3) return;
  ud.gridAt = { x: cx, y: cy, r, key: info.key };
  // The grid lines: at the camera and at growing steps to both sides, within the range, the last ones at its edges
  const line = (c, step, lo, hi) => Float32Array.from({ length: m }, (_, n) => {
    const k = n - WALK_GRID_N;
    if (k === -WALK_GRID_N) return lo;
    if (k === WALK_GRID_N) return hi;
    const off = k === 0 ? 0 : Math.sign(k) * step * WALK_GRID_GROWTH ** (Math.abs(k) - 1);
    return THREE.MathUtils.clamp(c + off, lo, hi);
  });
  const xs = line(cx, rx, info.x0, info.x1), ys = line(cy, ry, info.y0, info.y1);
  const out = [0, 0, 0], origin = [0, 0, 0];
  if (!info.inPlace) {
    info.place(xs[WALK_GRID_N], ys[WALK_GRID_N], origin); // the corner under you
    mesh.position.fromArray(origin);
    mesh.updateMatrixWorld(true);
  }
  const { position: pos, uv, groundXY } = mesh.geometry.attributes;
  for (let j = 0; j < m; j++) {
    for (let i = 0; i < m; i++) {
      const n = j * m + i, x = xs[i], y = ys[j];
      info.place(x, y, out);
      pos.setXYZ(n, out[0] - origin[0], out[1] - origin[1], out[2] - origin[2]);
      info.uv(x, y, out);
      uv.setXY(n, out[0], out[1]);
      info.xy(x, y, out);
      groundXY.setXY(n, out[0], out[1]);
    }
  }
  pos.needsUpdate = uv.needsUpdate = groundXY.needsUpdate = true;
}

// Height of the ground under a point (as altitudeOf): with the layers as walkLayers puts them the map under the
// data everywhere; otherwise that, or outside the data area the earth around it, where they are normally drawn
function groundUnder(p) {
  const s = globe ? globe.vscale : vscale(), { zmin, px, py } = state.geo;
  if (surfaceLaid()) return surfaceZ() * s - walkGap();
  const [x, y] = flatXY(p);
  const inside = x >= px[0] && x <= px.at(-1) && y >= py[0] && y <= py.at(-1);
  return (zmin - layerSize() * (inside ? 0.003 : 0.006)) * s;
}
// The lowest the camera goes above the ground with the mouse (orbiting, flying around): a person's 1.7 m. Without
// it the camera goes through the ground, flat or into the Earth on the globe.
const groundClearance = () => 0.0017;
function keepAboveGround() {
  if (!state.geo || !state.grid) return;
  const lowest = groundUnder(camera.position) + groundClearance();
  if (altitudeOf(camera.position) >= lowest) return;
  setAltitude(camera.position, lowest);
  if (!look.active) camera.lookAt(controls.target); // still at the orbit point, from where it is now
}
// With the mouse (Move → Orbit or Look around): Shift takes the camera down to the ground and Space up again, while
// held. The height above the ground changes by a part of itself (ORBIT_LIFT e-folds a second: 1000 km down to 100 m
// in 8 s, the last metres as calmly as the first kilometres), down to a person's height. Orbiting, the orbit point
// stays where it is, so the view levels out on the way down, on what you were looking at, and looks down on it
// again from higher up; looking around, the view stays as it is. Not while dragging to look or move (there Shift
// with the right button already means up and down). True when the camera moved.
const ORBIT_LIFT = 1.2;
function orbitLift(dt) {
  if (!state.geo || !state.grid || flight.active || walk.active || tour.active || look.drag) return false;
  const dir = (flyKeys.has('Space') ? 1 : 0) - (flyKeys.has('ShiftLeft') || flyKeys.has('ShiftRight') ? 1 : 0);
  if (!dir) return false;
  const ground = groundUnder(camera.position);
  const height = Math.max(altitudeOf(camera.position) - ground, groundClearance());
  setAltitude(camera.position, ground + Math.max(height * Math.exp(dir * ORBIT_LIFT * dt), groundClearance()));
  return true;
}
// The near plane near the ground: close enough for the ground at the feet
const walkNear = () => Math.max(groundClearance() * 0.4, (altitudeOf(camera.position) - groundUnder(camera.position)) * 0.4);

// The camera looking along the heading, pitched up, with its top up
function applyWalkView(out = camera.quaternion) {
  const { up, dir, m, o } = walkTmp;
  upAt(camera.position, up);
  dir.copy(walk.fwd).multiplyScalar(Math.cos(walk.pitch)).addScaledVector(up, Math.sin(walk.pitch));
  return out.setFromRotationMatrix(m.lookAt(o.set(0, 0, 0), dir, up));
}
// Keeps the heading horizontal where the camera is now (on the globe the vertical turns as you walk)
function levelHeading() {
  const up = upAt(camera.position, walkTmp.up);
  walk.fwd.addScaledVector(up, -walk.fwd.dot(up));
  if (walk.fwd.lengthSq() < 1e-12) walk.fwd.set(1, 0, 0).addScaledVector(up, -up.x);
  walk.fwd.normalize();
}

// Where walking starts: south of the KNMI tower, WALK.startSouth metres in the tower's own metres: the
// main building, which reaches 180 m south of the tower, is ahead, as wide as from 350 m away
function walkLandingPoint() {
  placeKnmiTower(true);
  const south = walkTmp.p.set(0, -1, 0).applyQuaternion(knmiTower.quaternion); // the tower's own y is north
  const to = knmiTower.position.clone().addScaledVector(south, WALK.startSouth * KNMI_SCALE);
  return setAltitude(to, groundUnder(to));
}

function startWalk() {
  if (walk.active || !state.geo) return false;
  if (tour.active) stopTour();
  endFlight();
  leaveLook();
  $('minimapOn').checked = true; // on foot the minimap and the compass show where you are and which way you look
  walkLayers(true);
  const to = walkLandingPoint();
  // Facing the KNMI tower, at the landing point
  const up = upAt(to, walkTmp.up), dir = walkTmp.dir.copy(knmiTower.position).sub(to);
  dir.addScaledVector(up, -dir.dot(up));
  if (dir.lengthSq() < 1e-12) dir.set(0, 1, 0).addScaledVector(up, -up.y); // (not placed: north)
  walk.fwd.copy(dir).normalize();
  walk.pitch = WALK.startPitch;
  stopWalking();
  const h0 = Math.max(altitudeOf(camera.position) - groundUnder(to), walkEye());
  walk.landing = { t: 0, from: camera.position.clone(), fromQ: camera.quaternion.clone(), to, h0 };
  walk.active = true;
  controls.enabled = false;
  $('vcWalk').checked = true;
  showKeysHint();
  requestRender();
  return true;
}

// Nothing changes but who has the camera: you stay where you are, the mouse orbits from there and the keys fly on
// from there, over the same ground (the layers stay as walkLayers laid them, until a new view: see fitCamera)
function stopWalk() {
  if (!walk.active) return;
  walk.active = false;
  walk.landing = walk.drag = null;
  walk.held = false;
  freeMouse();
  stopWalking();
  handOverToMouse();
  $('vcWalk').checked = false;
  showKeysHint();
  requestRender();
}

// One step of walking; true while the view changes
let surfaceWasLaid = false;
function walkStep(dt) {
  if (!state.geo) return false;
  if (walk.active || layersLifted) walkLayers(true); // also after walking, while flying on over the same ground
  else if (surfaceLaid() || surfaceWasLaid) walkLayers(false); // levels at their own height: the surface under them
  surfaceWasLaid = surfaceLaid(); // (once more after it, to put the layers back)
  if (!walk.active) return false;
  const p = walkTmp.p;
  const L = walk.landing;
  if (L) {
    // Gliding down: along the ground from above the start to the landing point, the height evenly in its
    // logarithm (so the last metres take as long as the first kilometres), turning to the walking view
    L.t = Math.min(1, L.t + dt / WALK.landTime);
    const e = L.t * L.t * (3 - 2 * L.t);
    p.lerpVectors(L.from, L.to, e);
    const h = Math.exp(Math.log(L.h0) + (Math.log(walkEye()) - Math.log(L.h0)) * e);
    camera.position.copy(setAltitude(p, groundUnder(p) + h));
    levelHeading();
    camera.quaternion.slerpQuaternions(L.fromQ, applyWalkView(walkTmp.q), e);
    if (L.t >= 1) walk.landing = null;
    fitWalkNear();
    return true;
  }
  const k = (code) => (flyKeys.has(code) ? 1 : 0);
  // With the mouse button held the mouse turns and looks (see mouseLook), so the arrow keys walk and strafe like W, A, S and D
  const arrows = mouseLook() ? 1 : 0, clamp1 = (v) => Math.max(-1, Math.min(1, v));
  const shift = k('ShiftLeft') || k('ShiftRight');
  // Space raises your eyes and Shift lowers them, as they take the camera up and down while orbiting (see
  // orbitLift): by a part of their height per second, while held. Shift only while no key walks: with one it is
  // the pace.
  const walkKeys = k('KeyW') || k('KeyS') || k('KeyA') || k('KeyD') || (arrows && (k('ArrowUp') || k('ArrowDown') || k('ArrowLeft') || k('ArrowRight')));
  const lift = k('Space') - (shift && !walkKeys ? 1 : 0);
  if (lift) setWalkEye(eyeKm() * Math.exp(lift * ORBIT_LIFT * dt));
  // km/h → km/s over the map
  const pace = (Number($('vcWalkSpeed').value) / 3600) * (shift ? WALK.run : 1);
  const f = 1 - Math.exp(-WALK.response * dt);
  walk.pace += (clamp1(k('KeyW') - k('KeyS') + arrows * (k('ArrowUp') - k('ArrowDown'))) * pace - walk.pace) * f;
  walk.side += (clamp1(k('KeyD') - k('KeyA') + arrows * (k('ArrowRight') - k('ArrowLeft'))) * pace - walk.side) * f;
  walk.turn += ((1 - arrows) * (k('ArrowLeft') - k('ArrowRight')) * WALK.turnRate - walk.turn) * f;
  walk.look += ((1 - arrows) * (k('ArrowUp') - k('ArrowDown')) * WALK.lookRate - walk.look) * f;
  for (const key of ['pace', 'side']) if (Math.abs(walk[key]) < pace * 1e-3) walk[key] = 0;
  for (const key of ['turn', 'look']) if (Math.abs(walk[key]) < 1e-4) walk[key] = 0;
  const levelling = k('KeyR') && walk.pitch !== 0;
  // Standing still too: not at eye height any more when the vertical scale (which the eyes are stretched with) or
  // the Height changed, so rise or sink to it
  const eyeNow = altitudeOf(camera.position) - groundUnder(camera.position);
  if (Math.abs(eyeNow - walkEye()) > walkEye() * 0.01) walk.falling = true;
  if (!walkMoving() && !levelling) return false;

  const up = upAt(camera.position, walkTmp.up);
  if (walk.turn) walk.fwd.applyAxisAngle(up, walk.turn * dt);
  walk.pitch = THREE.MathUtils.clamp(walk.pitch + walk.look * dt, -WALK.maxPitch, WALK.maxPitch);
  if (levelling) {
    walk.pitch *= Math.exp(-4 * dt);
    if (Math.abs(walk.pitch) < 1e-3) walk.pitch = 0;
  }
  const right = walkTmp.right.crossVectors(walk.fwd, up);
  p.copy(camera.position).addScaledVector(walk.fwd, walk.pace * dt).addScaledVector(right, walk.side * dt);
  // At eye height above the ground: rising or sinking smoothly to a new height (Height), or with the ground
  const target = groundUnder(p) + walkEye(), now = altitudeOf(p);
  const h = Math.max(target + (now - target) * Math.exp(-WALK.fallRate * dt), target - walkEye() * 0.5); // never into the ground
  walk.falling = Math.abs(h - target) > walkEye() * 0.01;
  camera.position.copy(setAltitude(p, walk.falling ? h : target));
  levelHeading();
  applyWalkView();
  fitWalkNear();
  return true;
}

// The near plane for the flat scene (on the globe fitClipPlanes takes walkNear into account)
function fitWalkNear() {
  if (globe) return;
  const near = Math.min(fitNear || camera.near, walkNear());
  if (Math.abs(camera.near - near) > near * 0.05) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
}

// Looking around with the mouse while walking, as in a video game: while the left button is held the mouse is
// captured (the cursor goes, and the mouse has no edges to stop at), and moving it turns you and looks up and
// down, while the keys walk and strafe. Letting go gives the mouse back. Where the mouse cannot be captured,
// dragging looks around instead: the view follows the mouse, as in a panorama.
// With the right button held you drag the scene, as in Look around: the view follows the mouse, as in a panorama,
// and the cursor stays.
const mouseLook = () => walk.active && document.pointerLockElement === canvas;
const freeMouse = () => { if (document.pointerLockElement === canvas) document.exitPointerLock(); };
function turnWalkView(yaw, pitch) {
  walk.fwd.applyAxisAngle(upAt(camera.position, walkTmp.up), yaw);
  walk.pitch = THREE.MathUtils.clamp(walk.pitch + pitch, -WALK.maxPitch, WALK.maxPitch);
  if (!walk.landing) applyWalkView();
  requestRender();
}
canvas.addEventListener('pointerdown', (e) => {
  if (!walk.active || mouseLook()) return;
  if (e.button === 2) { // drags the scene
    walk.drag = { x: e.clientX, y: e.clientY };
    try { canvas.setPointerCapture(e.pointerId); } catch { /* e.g. a synthetic event */ }
    return;
  }
  if (e.button !== 0) return;
  walk.held = true;
  walk.drag = { x: e.clientX, y: e.clientY }; // until the mouse is captured, or when it cannot be
  canvas.setPointerCapture(e.pointerId);
  try { Promise.resolve(canvas.requestPointerLock()).catch(() => {}); } catch { /* not possible here: dragging it is */ }
});
canvas.addEventListener('pointermove', (e) => {
  if (mouseLook()) {
    turnWalkView(-e.movementX * WALK.mouseRate, -e.movementY * WALK.mouseRate); // the view goes where the mouse goes
  } else if (walk.drag) {
    const dx = e.clientX - walk.drag.x, dy = e.clientY - walk.drag.y;
    walk.drag.x = e.clientX;
    walk.drag.y = e.clientY;
    turnWalkView(dx * WALK.dragRate, dy * WALK.dragRate);
  }
});
for (const type of ['pointerup', 'pointercancel']) {
  canvas.addEventListener(type, () => {
    walk.drag = null;
    walk.held = false;
    freeMouse();
  });
}
window.addEventListener('blur', () => { walk.held = false; freeMouse(); });
document.addEventListener('pointerlockchange', () => {
  walk.drag = null;
  if (!walk.held) freeMouse(); // captured only after the button was let go
  if (walk.active) showKeysHint();
});

// The key help at the bottom of the view: for flying, or for walking
const FLY_HINT = $('keysHint').innerHTML;
const WALK_HINT = 'Walk: <kbd>W</kbd><kbd>S</kbd> forward/back · <kbd>A</kbd><kbd>D</kbd> strafe · <kbd>←</kbd><kbd>→</kbd> turn · ' +
  '<kbd>↑</kbd><kbd>↓</kbd> look up/down · <kbd>R</kbd> look ahead · <kbd>Shift</kbd> 3× pace, standing still: lower · <kbd>Space</kbd> stop, held: higher · ' +
  '<kbd>Esc</kbd> stop walking · hold the mouse button: look around · right drag: drag the scene';
const WALK_MOUSE_HINT = 'Walk, mouse button held: move the mouse to look around · <kbd>W</kbd><kbd>S</kbd> or <kbd>↑</kbd><kbd>↓</kbd> forward/back · ' +
  '<kbd>A</kbd><kbd>D</kbd> or <kbd>←</kbd><kbd>→</kbd> strafe · <kbd>Shift</kbd> 3× pace, standing still: lower · <kbd>Space</kbd> stop, held: higher';
const LOOK_HINT = 'Look around: drag to look · right drag: move · wheel: forward/back · <kbd>Shift</kbd> down to the ground · ' +
  '<kbd>Space</kbd> up · <kbd>W</kbd><kbd>S</kbd> and the arrow keys: fly';
const ORBIT_HINT = 'Orbit: drag to turn · wheel: zoom · <kbd>Shift</kbd> down to the ground · <kbd>Space</kbd> up · ' +
  '<kbd>W</kbd><kbd>S</kbd> and the arrow keys: fly';
const showKeysHint = () => {
  $('keysHint').innerHTML = walk.active ? (mouseLook() ? WALK_MOUSE_HINT : WALK_HINT) : look.active ? LOOK_HINT : flight.active || tour.active ? FLY_HINT : ORBIT_HINT;
};

// Position, height, speed and heading while flying (or walking), at the bottom right of the view
let flightInfoAt = 0, flightIdleSince = 0;
function updateFlightInfo(now) {
  const el = $('flightInfo');
  const moving = flight.active && (flyKeys.size > 0 || flightMoving());
  if (moving) flightIdleSince = 0;
  else if (!flightIdleSince) flightIdleSince = now;
  const show = !!state.geo && (walk.active || moving || now - flightIdleSince < 1500); // always while walking
  el.classList.toggle('visible', show);
  if (!show || now - flightInfoAt < 100) return; // about ten updates a second is plenty
  flightInfoAt = now;
  const g = state.grid, { lon0, lat0, kx, ky, levelSpacing } = state.geo;
  const p = camera.position;
  let lon, lat, z;
  if (globe) {
    ({ lon, lat, height: z } = globe.unplace(p.x, p.y, p.z));
  } else {
    const x = lon0 + p.x / kx, y = lat0 + p.y / ky; // grid coordinates: lon/lat, or rotated on a native grid
    [lon, lat] = g.proj ? g.proj.toGeo(x, y) : [x, y];
    z = p.z / vscale();
  }
  if (walk.active) {
    const heading = viewBearing(); // against true north, as the compass
    const kmh = Math.hypot(walk.pace, walk.side) * 3600; // over the map
    const above = altitudeOf(p) - groundUnder(p); // km, of the walker: not stretched by the vertical scale
    el.innerHTML = `${fmt(Math.abs(lat), 3)}°${lat >= 0 ? 'N' : 'S'} ${fmt(Math.abs(lon), 3)}°${lon >= 0 ? 'E' : 'W'}` +
      `${walk.landing || Math.abs(above - eyeKm()) > eyeKm() * 0.2 ? ` · ${above >= 1 ? `${fmt(above, 1)} km` : `${fmt(above * 1000, 0)} m`} up` : ' · on foot'}<br>` +
      `<b>${fmtPace(kmh)}</b>${walk.pace < 0 ? ' backwards' : ''} · heading ${fmt(heading, 0)}°<br>` +
      `looking ${fmt(Math.abs(THREE.MathUtils.radToDeg(walk.pitch)), 0)}° ${walk.pitch >= 0 ? 'up' : 'down'}`;
    return;
  }
  let height;
  if (placedByHeight(g)) height = `${fmt(z / KM_SCALE, 2)} km`;
  else {
    // Level index from the height; levels are evenly spaced in the scene, extrapolated above and below the box
    const f = (g.nz - 1) - z / Math.max(levelSpacing, 1e-9);
    const step = g.nz > 1 ? g.levels[1] - g.levels[0] : 1;
    const level = g.levels[0] + f * step;
    height = level < g.levels[0] ? `above level ${g.levels[0]}` : level > g.levels.at(-1) ? `below level ${g.levels.at(-1)}` : `level ${fmt(level, 1)}`;
  }
  // Attitude of the plane: heading, pitch and bank (±180° upside down), from its axes and the local vertical
  const up = localUp(flyTmp.up), fwd = flyTmp.fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const right = flyTmp.right.set(1, 0, 0).applyQuaternion(camera.quaternion), bodyUp = flyTmp.bodyUp.set(0, 1, 0).applyQuaternion(camera.quaternion);
  const heading = viewBearing(); // against true north, as the compass
  const pitch = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(fwd.dot(up), -1, 1)));
  const bank = THREE.MathUtils.radToDeg(Math.atan2(-right.dot(up), bodyUp.dot(up)));
  const speed = flight.speed; // scene units are km horizontally
  el.innerHTML = `${fmt(Math.abs(lat), 3)}°${lat >= 0 ? 'N' : 'S'} ${fmt(Math.abs(lon), 3)}°${lon >= 0 ? 'E' : 'W'} · ${height}<br>` +
    `speed <b>${fmtPace(Math.abs(speed) * 3600)}</b>${speed < 0 ? ' backwards' : ''} · heading ${fmt(heading, 0)}°<br>` +
    `pitch ${fmt(pitch, 0)}° · bank ${fmt(bank, 0)}°${Math.abs(bank) > 90 ? ' (upside down)' : ''}`;
}

// ---------------------------------------------------------------- minimap
// A small map in the view (Appearance → Minimap and HUD): the data area as a rectangle, coastlines
// and borders, the KNMI and other weather services, where you are and which way you look, and what you can see: a wedge as wide as the view,
// as long as the visibility when one is set (otherwise a third of the area, fading out). In the scene's flat x and
// y (km over the map, also on the globe). The map itself is drawn once per area, the rest when you move.
const minimap = { base: null, for: null, key: '', at: 0, toPx: null, scale: 1 };
// Weather services on the minimap, as points of reference: the KNMI (which also stands in the scene, see knmiTower),
// the Finnish and the Norwegian meteorological institutes, and the three sites of ECMWF. left: the name to the left
// of its dot, above: over it (where others are close by)
const MET_OFFICES = [
  { name: 'KNMI', lon: 5.1783, lat: 52.1017, above: true }, // De Bilt
  { name: 'FMI', lon: 24.9612, lat: 60.2037 }, // Helsinki, Kumpula
  { name: 'MET Norway', lon: 10.72, lat: 59.9423 }, // Oslo, Blindern
  { name: 'ECMWF', lon: -0.9508, lat: 51.4194, left: true }, // Reading, Shinfield Park
  { name: 'ECMWF', lon: 7.138, lat: 50.7036 }, // Bonn
  { name: 'ECMWF', lon: 11.3594, lat: 44.5206 }, // Bologna, Tecnopolo
];
const MINIMAP_WIDTH = 210;
const minimapShown = () => $('minimapOn').checked && !!state.geo && !!state.grid; // in every way of moving
// The flat scene x, y of a scene point (on the globe from where it is on the Earth)
function flatXY(p) {
  if (!globe) return [p.x, p.y];
  const u = globe.unplace(p.x, p.y, p.z);
  return [u.x, u.y];
}

// The compass with the minimap: a strip at the top of the view with the directions you look at, as in a game. The
// one you look at is in the middle (and under it in degrees), with 50° to either side: north, east, south and west,
// the four between them, a number every 30° and a mark every 5°. Against true north, also on a rotated grid and on
// the globe. Looking straight down (or up) it is the direction the top of the view points at.
const COMPASS = { width: 440, height: 40, span: 100 }; // px, and the degrees across it
const compass = { key: '', at: 0, up: new THREE.Vector3(), dir: new THREE.Vector3(), o: new THREE.Vector3(), north: new THREE.Vector3(), east: new THREE.Vector3() };
// The direction of the view over the ground, in degrees clockwise from true north
function viewBearing() {
  const { up, dir, o, north, east } = compass, p = camera.position;
  upAt(p, up);
  dir.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const steep = dir.dot(up);
  if (Math.abs(steep) > 0.985) dir.set(0, steep > 0 ? -1 : 1, 0).applyQuaternion(camera.quaternion); // straight down or up: by the top of the view
  let lon, lat;
  if (globe) ({ lon, lat } = globe.unplace(p.x, p.y, p.z));
  else {
    const { lon0, lat0, kx, ky } = state.geo, x = lon0 + p.x / kx, y = lat0 + p.y / ky;
    [lon, lat] = state.grid.proj ? state.grid.proj.toGeo(x, y) : [x, y];
  }
  lat = THREE.MathUtils.clamp(lat, -89.9, 89.89);
  sceneAtLonLat(lon, lat, o);
  sceneAtLonLat(lon, lat + 0.01, north).sub(o);
  north.addScaledVector(up, -north.dot(up)).normalize();
  east.crossVectors(north, up);
  return (THREE.MathUtils.radToDeg(Math.atan2(dir.dot(east), dir.dot(north))) + 360) % 360;
}
// The clock beside the compass: the date and time shown (UTC, the moment of the animation, also between two times) in
// the lit segments of a digital clock: seven per figure, the unlit ones faintly there, slanted, with a glow. The
// date smaller, the time large.
const LED_SEGMENTS = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g' };
const LED = { width: 258, height: 40, lit: '#b8c8da', glow: 'rgba(184, 200, 218, 0.75)', unlit: 'rgba(184, 200, 218, 0.08)', edge: 'rgba(8, 12, 18, 0.75)' }; // lit: the colour of the compass' letters
const ledClock = { key: '', under: false };
// One figure (or - : .) of w × h px with segments t thick, its top left at x, y; returns its width
function ledChar(ctx, ch, x, y, w, h, t) {
  if (ch === ' ') return w * 0.6;
  if (ch === ':' || ch === '.') {
    for (const [colour, blur] of [[LED.edge, t * 1.2], [LED.lit, t * 2.2]]) {
      ctx.fillStyle = colour;
      ctx.shadowColor = colour === LED.edge ? LED.edge : LED.glow;
      ctx.shadowBlur = blur;
      for (const f of ch === ':' ? [0.3, 0.7] : [1 - t / (2 * h)]) ctx.fillRect(x + t * 0.3, y + h * f - t / 2, t, t);
    }
    ctx.shadowBlur = 0;
    return t * 1.6;
  }
  const x0 = x + t / 2, x1 = x + w - t / 2, y0 = y + t / 2, ym = y + h / 2, y1 = y + h - t / 2, gap = 0.6;
  // A bar between two points, pointed at its ends
  const bar = (ax, ay, bx, by) => {
    const horizontal = ay === by, a = t / 2;
    ctx.beginPath();
    if (horizontal) {
      ctx.moveTo(ax + gap, ay); ctx.lineTo(ax + gap + a, ay - a); ctx.lineTo(bx - gap - a, by - a);
      ctx.lineTo(bx - gap, by); ctx.lineTo(bx - gap - a, by + a); ctx.lineTo(ax + gap + a, ay + a);
    } else {
      ctx.moveTo(ax, ay + gap); ctx.lineTo(ax + a, ay + gap + a); ctx.lineTo(bx + a, by - gap - a);
      ctx.lineTo(bx, by - gap); ctx.lineTo(bx - a, by - gap - a); ctx.lineTo(ax - a, ay + gap + a);
    }
    ctx.fill();
  };
  const segments = { a: [x0, y0, x1, y0], b: [x1, y0, x1, ym], c: [x1, ym, x1, y1], d: [x0, y1, x1, y1], e: [x0, ym, x0, y1], f: [x0, y0, x0, ym], g: [x0, ym, x1, ym] };
  const lit = LED_SEGMENTS[ch] ?? '';
  for (const [name, ends] of Object.entries(segments)) {
    const on = lit.includes(name);
    if (on) {
      // A dark edge first, so the figures read on a light sky too (it does not show on a dark one)
      ctx.fillStyle = ctx.shadowColor = LED.edge;
      ctx.shadowBlur = t * 1.2;
      bar(...ends);
      ctx.shadowColor = LED.glow;
    }
    ctx.fillStyle = on ? LED.lit : LED.unlit;
    ctx.shadowBlur = on ? t * 2.2 : 0;
    bar(...ends);
  }
  ctx.shadowBlur = 0;
  return w;
}
function ledText(ctx, text, x, y, w, h, t) {
  for (const ch of text) x += ledChar(ctx, ch, x, y, w, h, t) + t * 1.1;
  return x;
}
// How wide ledText draws a text
const ledWidth = (text, w, t) => [...text].reduce((sum, ch) => sum + (ch === ' ' ? w * 0.6 : ch === ':' || ch === '.' ? t * 1.6 : w) + t * 1.1, 0);
// A unit (or UTC) in plain letters after the figures: seven segments cannot make a T, a k or an m
function ledUnit(ctx, text, x) {
  ctx.font = '600 10px system-ui, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = LED.edge;
  ctx.shadowBlur = 3;
  ctx.fillStyle = LED.edge;
  ctx.fillText(text, x, 32);
  ctx.fillStyle = LED.lit;
  ctx.fillText(text, x, 32);
  ctx.shadowColor = LED.glow;
  ctx.shadowBlur = 0;
  return x + ctx.measureText(text).width;
}
// The same canvas set-up for the clock and for the speed and height: its size, cleared, slanted, with the glow
function ledCanvas(canvas, left, top) {
  const { width: W, height: H } = LED, dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== W * dpr) {
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
  }
  canvas.style.left = `${left}px`;
  canvas.style.top = `${top}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.setTransform(dpr, 0, -0.14 * dpr, dpr, 0.14 * H * dpr, 0); // slanted, as the figures of a clock are
  ctx.shadowColor = LED.glow;
  return ctx;
}
// top: of the compass; right of it, up to rightEnd, or under it where there is no room beside it (the view is narrow, or the text
// in the bottom right corner reaches that far up)
function updateLedClock(top, rightEnd) {
  const canvas = $('ledClock'), viewBox = $('view').getBoundingClientRect(), view = viewBox.width;
  const beside = view / 2 + COMPASS.width / 2 + 14;
  const hud = $('hud').getBoundingClientRect();
  const hudInTheWay = hud.width > 0 && hud.left - viewBox.left < beside + LED.width + 8 && hud.bottom - viewBox.top > top && hud.top - viewBox.top < top + LED.height;
  const fits = beside + LED.width + 8 <= Math.min(view, rightEnd) && !hudInTheWay;
  const iso = new Date(Math.round(skyTime() / 60000) * 60000).toISOString(); // 2026-11-23T12:07:00.000Z
  const key = `${iso} ${top} ${view} ${fits}`;
  if (key === ledClock.key) return;
  ledClock.key = key;
  const ctx = ledCanvas(canvas, fits ? beside : Math.max(8, (view - LED.width) / 2), fits ? top : top + COMPASS.height + 10);
  let x = 8;
  x = ledText(ctx, iso.slice(0, 10), x, 17, 8, 15, 2) + 8; // the date
  x = ledText(ctx, iso.slice(11, 16), x, 7, 14, 25, 3.2) + 4; // the time
  ledUnit(ctx, 'UTC', x);
  ledClock.under = !fits;
}

// The speed and the height above the ground, left of the compass in the same lit figures. The speed is what the
// camera really covers over the map, measured four times a second, however it moves (walking, flying, flying around
// by itself, with the mouse); while walking it is the pace as it feels (the walker is stretched like every height,
// and covers that much more of the map). The height is in km, or m below 1 km.
const hudMotion = { p: new THREE.Vector3(), t: 0, kmh: 0, key: '' };
function hudSpeed(now) {
  const m = hudMotion, p = camera.position;
  if (!m.t) { m.p.copy(p); m.t = now; }
  const dt = (now - m.t) / 1000;
  if (dt >= 0.25) {
    const [x0, y0] = flatXY(m.p), [x1, y1] = flatXY(p);
    const kmh = (Math.hypot(x1 - x0, y1 - y0) / dt) * 3600;
    m.kmh = kmh < 1e-3 ? 0 : 0.5 * (m.kmh + kmh); // a little smoothed; standing still at once
    m.p.copy(p);
    m.t = now;
  }
  return m.kmh;
}
function updateLedFlight(now, top) {
  const canvas = $('ledFlight'), view = $('view').clientWidth, p = camera.position;
  const kmh = hudSpeed(now);
  const speed = kmh < 9999.5
    ? [kmh < 10 && kmh > 0 ? kmh.toFixed(1) : String(Math.round(kmh)), 'km/h']
    : [kmh / 3600 < 100 ? (kmh / 3600).toFixed(1) : String(Math.round(kmh / 3600)), 'km/s'];
  // In the scale of the data's heights (the vertical scale stretches them), so next to a cloud at 3 km it reads
  // 3 km; on foot your own height, which the vertical scale does not stretch
  const km = Math.max(altitudeOf(p) - groundUnder(p), 0) / (walk.active ? 1 : heightStretch());
  const height = km < 0.9995 ? [String(Math.round(km * 1000)), 'm'] : [km < 10 ? km.toFixed(2) : km < 100 ? km.toFixed(1) : String(Math.round(km)), 'km'];
  // Left of the compass, its right end beside it; where there is no room there, under it (under the clock when
  // that is there too)
  const left = view / 2 - COMPASS.width / 2 - 14 - LED.width, fits = left >= (document.body.classList.contains('panel-hidden') ? 50 : 8);
  const key = `${speed} ${height} ${top} ${view} ${fits} ${ledClock.under}`;
  if (key === hudMotion.key) return;
  hudMotion.key = key;
  const ctx = ledCanvas(canvas, fits ? left : Math.max(8, (view - LED.width) / 2), fits ? top : top + COMPASS.height + 10 + (ledClock.under ? LED.height + 4 : 0));
  const w = 14, t = 3.2, unit = (text) => { ctx.font = '600 10px system-ui, sans-serif'; return ctx.measureText(text).width; };
  const total = ledWidth(speed[0], w, t) + 2 + unit(speed[1]) + 18 + ledWidth(height[0], w, t) + (height[1] ? 2 + unit(height[1]) : 0);
  let x = LED.width - 8 - total; // against the compass
  x = ledUnit(ctx, speed[1], ledText(ctx, speed[0], x, 7, w, 25, t) + 2) + 18;
  x = ledText(ctx, height[0], x, 7, w, 25, t) + 2;
  if (height[1]) ledUnit(ctx, height[1], x);
}
function updateCompass(now) {
  const canvas = $('compass'), shown = minimapShown();
  if (canvas.hidden === shown) canvas.hidden = $('ledClock').hidden = $('ledFlight').hidden = !shown;
  if (!shown || now - compass.at < 50) return;
  const bearing = viewBearing();
  // Under the view controls; at the top of the view when they are folded away (what is left of them, a button in
  // the top right corner, does not reach the compass then; the clock stays left of it)
  const controls = $('viewControls').getBoundingClientRect(), viewBox = $('view').getBoundingClientRect();
  const clear = controls.left > viewBox.left + viewBox.width / 2 + COMPASS.width / 2 + 8;
  const top = clear ? 10 : Math.round(controls.bottom - viewBox.top) + 8;
  updateLedClock(top, clear ? controls.left - viewBox.left - 8 : viewBox.width);
  updateLedFlight(now, top);
  const key = `${bearing.toFixed(1)} ${top}`;
  if (key === compass.key) return;
  compass.key = key;
  compass.at = now;
  const { width: W, height: H, span } = COMPASS, dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== W * dpr) {
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
  }
  canvas.style.top = `${top}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const perDeg = W / span, names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  for (let d = Math.ceil((bearing - span / 2) / 5) * 5; d <= bearing + span / 2; d += 5) {
    const x = W / 2 + (d - bearing) * perDeg, a = ((d % 360) + 360) % 360;
    const fade = Math.min(1, (1 - Math.abs(d - bearing) / (span / 2)) * 4); // out towards the ends
    const main = a % 90 === 0, named = a % 45 === 0, numbered = a % 30 === 0;
    ctx.globalAlpha = fade;
    ctx.fillStyle = a === 0 ? '#ff8c1a' : main ? '#f2f6fa' : '#b8c8da';
    ctx.fillRect(x - (main ? 1 : 0.5), 0, main ? 2 : 1, named ? 8 : numbered ? 6 : 4);
    if (named) {
      ctx.font = `${main ? '600 15px' : '12px'} system-ui, sans-serif`;
      ctx.fillText(names[a / 45], x, 23);
    } else if (numbered) {
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillText(String(a), x, 21);
    }
  }
  // What you look at: a mark in the middle, and the degrees under it
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#ffe082';
  ctx.beginPath();
  ctx.moveTo(W / 2, 9);
  ctx.lineTo(W / 2 - 4, 1);
  ctx.lineTo(W / 2 + 4, 1);
  ctx.fill();
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.fillText(`${String(Math.round(bearing) % 360).padStart(3, '0')}°`, W / 2, H - 3);
}

function minimapBase() {
  const { px, py, lon0, lat0, kx, ky } = state.geo, proj = state.grid.proj;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (minimap.base && minimap.for?.geo === state.geo && minimap.for.borders === state.borders && minimap.for.dpr === dpr) return minimap.base;
  const w = px.at(-1) - px[0], h = py.at(-1) - py[0], margin = Math.max(w, h) * 0.07;
  const W = MINIMAP_WIDTH, H = Math.round(THREE.MathUtils.clamp((W * (h + 2 * margin)) / (w + 2 * margin), 110, 280));
  const scale = Math.min(W / (w + 2 * margin), H / (h + 2 * margin));
  const cx = (px[0] + px.at(-1)) / 2, cy = (py[0] + py.at(-1)) / 2;
  const toPx = (x, y) => [W / 2 + (x - cx) * scale, H / 2 - (y - cy) * scale];
  const base = document.createElement('canvas');
  base.width = Math.round(W * dpr);
  base.height = Math.round(H * dpr);
  const ctx = base.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.fillStyle = 'rgba(14, 20, 28, 0.82)';
  ctx.fillRect(0, 0, W, H);
  // The data area
  const [x0, y0] = toPx(px[0], py.at(-1)), [x1, y1] = toPx(px.at(-1), py[0]);
  ctx.fillStyle = 'rgba(125, 160, 195, 0.16)';
  ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  // Coastlines and borders
  if (state.borders) {
    ctx.strokeStyle = 'rgba(200, 211, 222, 0.5)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (const line of gridBorders(proj)) {
      let pen = false, last = 0;
      for (const [gx, gy] of line) {
        const jump = proj?.degrees !== false && pen && Math.abs(gx - last) > 180; // across the (rotated) date line
        last = gx;
        const [X, Y] = toPx((gx - lon0) * kx, (gy - lat0) * ky);
        if (X < -W || X > 2 * W || Y < -H || Y > 2 * H) { pen = false; continue; } // far outside the map
        if (pen && !jump) ctx.lineTo(X, Y);
        else ctx.moveTo(X, Y);
        pen = true;
      }
    }
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(170, 195, 220, 0.9)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  // The weather services
  ctx.font = '9.5px system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffcf70';
  for (const { name, lon, lat, left, above } of MET_OFFICES) {
    const [gx, gy] = proj ? proj.toRot(lon, lat) : [lon, lat];
    const [bx, by] = toPx((gx - lon0) * kx, (gy - lat0) * ky);
    if (bx < 0 || bx > W || by < 0 || by > H) continue;
    ctx.beginPath();
    ctx.arc(bx, by, 2.2, 0, 2 * Math.PI);
    ctx.fill();
    ctx.textAlign = above ? 'center' : left ? 'right' : 'left';
    ctx.fillText(name, above ? bx : bx + (left ? -4.5 : 4.5), above ? by - 8 : by);
  }
  ctx.textAlign = 'left';
  // A scale: a round length of about a quarter of the map
  const km = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].findLast((v) => v * scale <= W * 0.3) ?? 1;
  ctx.strokeStyle = ctx.fillStyle = 'rgba(200, 211, 222, 0.85)';
  ctx.beginPath();
  ctx.moveTo(8, H - 8);
  ctx.lineTo(8 + km * scale, H - 8);
  ctx.stroke();
  ctx.fillText(`${km} km`, 8, H - 15);
  Object.assign(minimap, { base, for: { geo: state.geo, borders: state.borders, dpr }, toPx, scale, W, H, dpr, key: '' });
  return base;
}

function updateMinimap(now) {
  const canvas = $('minimap'), box = $('minimapBox'), shown = minimapShown();
  if (box.hidden === shown) box.hidden = !shown;
  if (!shown || now - minimap.at < 80) return; // about twelve times a second is plenty
  // Just above the key help where there is room beside the time line; above the time line where that reaches under it
  const beside = $('loadBlocks').getBoundingClientRect().left - $('view').getBoundingClientRect().left > 12 + (minimap.W || MINIMAP_WIDTH) + 10;
  const bottom = beside ? '34px' : '112px';
  if (box.style.bottom !== bottom) box.style.bottom = bottom;
  // Where you are and which way you look, over the map
  const [x, y] = flatXY(camera.position);
  const ahead = (v) => {
    const [ax, ay] = flatXY(walkTmp.o.copy(camera.position).addScaledVector(v, globe ? 5 : 1));
    return [ax - x, ay - y];
  };
  let [dx, dy] = ahead(walkTmp.dir.set(0, 0, -1).applyQuaternion(camera.quaternion));
  if (Math.hypot(dx, dy) < (globe ? 0.5 : 0.1)) [dx, dy] = ahead(walkTmp.dir.set(0, 1, 0).applyQuaternion(camera.quaternion)); // looking straight down or up
  const heading = Math.atan2(dx, dy); // clockwise from the map's up
  const visibility = walkVisibility();
  const key = `${x.toFixed(2)},${y.toFixed(2)},${heading.toFixed(3)},${visibility},${camera.aspect.toFixed(3)}`;
  const base = minimapBase();
  if (key === minimap.key) return;
  minimap.key = key;
  minimap.at = now;
  const { W, H, dpr, toPx, scale } = minimap;
  if (canvas.width !== base.width || canvas.height !== base.height) {
    canvas.width = base.width;
    canvas.height = base.height;
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(base, 0, 0);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // You, kept within the map when you are beyond its edge
  let [X, Y] = toPx(x, y);
  X = THREE.MathUtils.clamp(X, 6, W - 6);
  Y = THREE.MathUtils.clamp(Y, 6, H - 6);
  // What you can see: as wide as the view; as far as the visibility, or without one a third of the area, fading out
  const half = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect);
  const r = Math.max((visibility > 0 ? visibility : state.geo.ext / 3) * scale, 14);
  const angle = Math.atan2(-Math.cos(heading), Math.sin(heading)); // on the canvas, where y is down
  const glow = ctx.createRadialGradient(X, Y, 0, X, Y, r);
  glow.addColorStop(0, 'rgba(255, 224, 130, 0.6)');
  glow.addColorStop(1, `rgba(255, 224, 130, ${visibility > 0 ? 0.22 : 0})`);
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.moveTo(X, Y);
  ctx.arc(X, Y, r, angle - half, angle + half);
  ctx.closePath();
  ctx.fill();
  if (visibility > 0) {
    ctx.strokeStyle = 'rgba(255, 224, 130, 0.7)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
  }
  // And you: an arrowhead along your heading
  ctx.save();
  ctx.translate(X, Y);
  ctx.rotate(heading);
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = 'rgba(10, 14, 20, 0.9)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, -6);
  ctx.lineTo(4, 4.5);
  ctx.lineTo(0, 2.2);
  ctx.lineTo(-4, 4.5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

// On the globe the camera can go from near the data to far out in space: the far plane must stay beyond the
// whole Earth, and the near plane grows with the distance so the depth buffer keeps its precision
function fitClipPlanes() {
  const toCentre = camera.position.distanceTo(skyTmp.centre.fromArray(globe.centre));
  const far = toCentre + EARTH_RADIUS * 1.5;
  let near = Math.max(1, Math.min(far / 2000, Math.max(toCentre - EARTH_RADIUS * 1.2, 0) * 0.02 + 2));
  near = Math.min(near, walkNear()); // the ground at the feet, when the camera is low
  if (Math.abs(camera.far - far) > far * 0.01 || Math.abs(camera.near - near) > near * 0.05) {
    camera.far = far;
    camera.near = near;
    camera.updateProjectionMatrix();
  }
}

// On the globe the sky's horizon follows the local vertical at the camera, and fades to black space with stars all
// around as the camera gets far above the Earth. Flat: the horizon is horizontal, as before. The stars, sun and
// moon are not turned with it (they are in the scene's frame); they are hidden below the local horizon.
// The radius of the sky, stars, sun and moon around the camera: just inside the far plane. While walking the near
// plane is so close (centimetres, for the ground at the feet) that just inside the far plane rounds to beyond it in
// places, and parts of the sky are cut away: then 1000 near planes out. They are drawn first and do not hide
// anything by depth, so how far out they are does not matter for what covers them (on the globe from afar it does:
// the Earth hides the sun and moon there, so the overview keeps them at the far plane).
const skyRadius = (f) => (layersLifted || !globe ? Math.min(camera.far * f, camera.near * 1000 * f) : camera.far * f);

// The near plane of the flat view (not walking: see fitWalkNear): as fitCamera set it, or closer when the camera is
// close to the orbit point or the ground, so small things there, like the KNMI, are not cut away when zoomed in
let fitNear = 0;
function fitFlatNear() {
  if (globe || walk.active || !state.geo || !fitNear) return;
  const toTarget = camera.position.distanceTo(controls.target);
  const aboveGround = Math.max(camera.position.z - groundUnder(camera.position), 0);
  const near = Math.min(fitNear, Math.max(Math.min(toTarget / 300, aboveGround / 2), fitNear / 5000));
  if (Math.abs(camera.near - near) > near * 0.05) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
}
const skyTmp = { up: new THREE.Vector3(), z: new THREE.Vector3(0, 0, 1), q: new THREE.Quaternion(), sun: new THREE.Vector3(), centre: new THREE.Vector3(), p: new THREE.Vector3() };
function updateSkyObjects() {
  const u = skyDomeMaterial.uniforms;
  let space = 0;
  if (globe) {
    skyTmp.up.copy(camera.position).sub(skyTmp.centre.fromArray(globe.centre));
    // Black space from where it is in reality: the sky fades out between 20 and 100 km above the ground, in real
    // km (heights in the scene are stretched: KM_SCALE units per km, times the vertical scale)
    const ground = EARTH_RADIUS + (state.geo?.zmin ?? 0) * globe.vscale;
    const altitude = skyTmp.up.length() - ground;
    // The sky reaches down to where the globe's horizon is, lower the higher the camera: the horizon of the Earth
    // around the data, which lies a little below the map under the data (see groundUnder)
    const earth = EARTH_RADIUS + ((state.geo?.zmin ?? 0) - (state.geo ? layerSize() * 0.006 : 0)) * globe.vscale;
    const cosDip = Math.min(1, earth / Math.max(skyTmp.up.length(), 1e-6));
    u.dip.value.set(cosDip, Math.sqrt(1 - cosDip * cosDip));
    space = THREE.MathUtils.smoothstep(altitude / (KM_SCALE * globe.vscale), 20, 100);
    skyTmp.up.normalize();
  } else {
    skyTmp.up.set(0, 0, 1);
    u.dip.value.set(1, 0);
  }
  const up = skyTmp.up;
  if (skyGroup.visible) {
    skyGroup.position.copy(camera.position); // centred on the camera: infinitely far away
    skyGroup.scale.setScalar(skyRadius(0.9)); // inside the far plane
    skyGroup.quaternion.setFromUnitVectors(skyTmp.z, up);
    u.space.value = space;
    // The sun direction in the sky's own (rotated) coordinates
    if (sunState.dir) u.sunDir.value.copy(sunState.dir).applyQuaternion(skyTmp.q.copy(skyGroup.quaternion).invert());
  }
  if (celestialGroup.visible) {
    celestialGroup.position.copy(camera.position);
    celestialGroup.scale.setScalar(skyRadius(0.99)); // just inside the far plane, behind everything else
    starUniforms.up.value.copy(up);
    starUniforms.space.value = space;
    starUniforms.pixelRatio.value = renderer.getPixelRatio();
    // Names: of stars above the horizon (or anywhere in space), fading out by day like the stars
    const names = $('starNamesOn').checked, fade = Math.max(space, starUniforms.fade.value);
    for (const label of starNameLabels) {
      const above = label.position.dot(up) > 0;
      label.visible = names && fade > 0.15 && (above || space > 0.5);
      label.material.opacity = 0.8 * fade * hazeClear(label.position.dot(up) / 0.98); // 0.98: how far out the stars are
    }
  }
  if (sunGroup.visible) {
    sunGroup.position.copy(camera.position);
    sunGroup.scale.setScalar(skyRadius(0.97));
    // Below the local horizon the sun and moon are hidden, except far out in space (there the globe hides them)
    const disc = sunGroup.children[0];
    if (sunState.dir) disc.visible = space > 0.5 || sunState.dir.dot(up) > -0.06;
    if (moonState.dir) moon.visible = space > 0.5 || moonState.dir.dot(up) > -0.02;
    // Through haze the sun is dimmer and redder (the low sun most), the moon dimmer
    const sunClear = sunState.dir ? hazeClear(sunState.dir.dot(up)) : 1;
    disc.material.opacity = sunClear;
    disc.material.color.setRGB(1, 0.5 + 0.5 * sunClear, 0.25 + 0.75 * sunClear);
    if (realLight.on) disc.material.color.multiply(realLight.sun); // and redder the lower it is
    moonMaterial.uniforms.clear.value = moonState.dir ? hazeClear(moonState.dir.dot(up)) : 1;
    moonMaterial.uniforms.night.value = Math.max(space, starUniforms.fade.value);
  }
}

// three.js deletes a shader program when the last material using it is disposed. Rebuilding scene content (another
// area or grid, or the base map arriving) disposes materials and makes the same kinds again, so the same programs
// were compiled and linked again, which holds up the first frame of the new scene. Every program is therefore kept,
// by counting it as used once more than it is. There are only some tens of different ones.
const keptPrograms = new WeakSet();
function keepShaderPrograms() {
  for (const program of renderer.info.programs) {
    if (keptPrograms.has(program)) continue;
    keptPrograms.add(program);
    program.usedTimes++;
  }
}

// Drawing only when something changes, so an idle view costs (almost) nothing. Things that change the scene
// call requestRender; camera motion, flying, banking and streamlines keep drawing while they are active.
function requestRender(frames = 2) {
  renderFrames = Math.max(renderFrames, frames);
}
// Any input in the page can change what is shown (sliders, checkboxes, menus, keys)
for (const type of ['input', 'change', 'click', 'keydown', 'keyup']) document.addEventListener(type, () => requestRender(), true);
controls.addEventListener('change', () => requestRender());

// Frame rate (Appearance → Frame rate): frames drawn per second, the longest gap between two frames (a stutter
// shows up there) and the page's own time per frame, over half a second. The view is drawn on demand: idle when
// nothing has been drawn for a while.
const fpsStats = { frames: 0, since: performance.now(), last: 0, worst: 0, js: 0, shownIdle: false, drawing: false };
// wasDrawing: the previous display frame was drawn too, so the gap is a stutter, not a pause after idling
function countFrame(start, end, wasDrawing) {
  const s = fpsStats;
  if (wasDrawing) s.worst = Math.max(s.worst, start - s.last);
  s.last = start;
  s.drawing = true;
  s.frames++;
  s.js += end - start;
}
function updateFps(now) {
  const s = fpsStats, el = $('fps');
  el.hidden = !$('fpsOn').checked;
  if (el.hidden || now - s.since < 500) return;
  if (s.frames) {
    const fps = (s.frames * 1000) / (now - s.since);
    el.innerHTML = `<b>${fps.toFixed(0).padStart(3)}</b> fps · worst <span class="${s.worst > 50 ? 'slow' : ''}">${s.worst.toFixed(0).padStart(3)} ms</span> · cpu ${(s.js / s.frames).toFixed(1).padStart(4)} ms` +
      (smooth.shown < 1 ? ` · volume ${Math.round(smooth.shown * 100)}%` : '');
    s.shownIdle = false;
  } else if (!s.shownIdle && now - s.last > 1000) {
    el.innerHTML = '<b>idle</b> · drawn when something changes';
    s.shownIdle = true;
  }
  Object.assign(s, { frames: 0, since: now, worst: 0, js: 0 });
}

// ---------------------------------------------------------------- fog and mist
// Visibility → from the model: fog and mist as the model has them, from its visibility at 2 m (see fog.js), a field
// of the collection with the near-surface fields beside the open one, asked per time on the grid of the data: one
// small request (a level, a parameter), for the shown time and the next.
// Two things follow from it. Around the camera: the visibility of the haze (see updateHaze) is the model's where the
// camera is, while it is low (in the fog: fully below FOG.inside km above the ground, not at all above FOG.above km,
// from where the haze of the whole view would hide what is clear elsewhere). On the ground: a white layer, as
// opaque as the fog hides the ground (see fogOpacity), so fog and mist show from above. Between two times both
// follow the shown moment.
const FOG = { clear: 150, inside: 0.15, above: 0.6, lowest: 0.03 }; // km
const FOG_BELOW = 0.0021; // built that part of the area's size below the data, between the grid cells and the borders
const fogDay = new THREE.Color(0xf2f5f8);

// What is known of the collection with the visibility beside the open one: { param, z, instances } or false
async function fogAbout(url) {
  try {
    const [collection, list] = await Promise.all([fetchJSON(url, { retries: 0 }), fetchJSON(`${url}/instances`, { retries: 0 }).then((j) => j.instances || [], () => [])]);
    const param = visibilityParamOf(collection);
    if (!param) return false;
    return { param, z: Number(collection.extent?.vertical?.values?.[0] ?? 2), instances: list.map((i) => i.id) };
  } catch {
    return false;
  }
}
// The request of the visibility on the grid of g at a time, and what it is kept under
function fogRequest(g, time) {
  const about = fog.about, nx = g.nx, ny = g.ny;
  const dx = (g.lons[nx - 1] - g.lons[0]) / Math.max(nx - 1, 1) / 2, dy = (g.lats[ny - 1] - g.lats[0]) / Math.max(ny - 1, 1) / 2;
  const opts = {
    collectionUrl: fog.url, datetime: time, params: [about.param], levels: [about.z], allLevels: [about.z], levelsPerRequest: 1, stride: 1,
    // The run of the data, or the newest the collection has (the near-surface fields can come a run later)
    instance: about.instances.includes(g.instance) ? g.instance : about.instances[0] ?? '',
    bbox: [g.lons[0] - dx, g.lats[0] - dy, g.lons[nx - 1] + dx, g.lats[ny - 1] + dy].map((v) => +v.toFixed(6)),
    crs: g.crs || undefined, resolution: [nx, ny],
  };
  return { opts, key: JSON.stringify([opts.collectionUrl, opts.instance, time, opts.bbox, opts.crs, opts.resolution]) };
}
// The field of a time: there, or asked for (undefined meanwhile; null when the model has none for it)
function fogField(g, time) {
  const { opts, key } = fogRequest(g, time);
  const have = fog.fields.get(key);
  if (have !== undefined && !(have?.failed && Date.now() - have.failed > 60000)) return have?.failed ? null : have;
  fog.fields.set(key, { failed: Infinity }); // being loaded: not asked again
  loadCube(opts).then(
    (grid) => visibilityField(grid, fog.about.param),
    (e) => { console.warn(e); return { failed: Date.now() }; }, // asked again in a minute
  ).then((field) => {
    fog.fields.set(key, field);
    for (const old of [...fog.fields.keys()].slice(0, Math.max(0, fog.fields.size - 80))) fog.fields.delete(old); // the oldest go
    requestRender();
  });
  return undefined;
}
// The two fields around the shown moment and how far it is from the first to the second, or null
function fogNow() {
  const g = state.grid, about = fog.about;
  if (!g || !about) return null;
  const { ms, iso } = timelineTimes(), moment = skyTime();
  let i = iso.indexOf(g.datetime);
  if (i < 0) return null;
  while (i > 0 && ms[i] > moment) i--;
  while (i < ms.length - 2 && ms[i + 1] <= moment) i++;
  const next = i + 1 < ms.length && moment > ms[i] ? i + 1 : -1;
  const a = fogField(g, iso[i]), b = next >= 0 ? fogField(g, iso[next]) : null;
  if (anim.playing && i + 2 < ms.length) fogField(g, iso[i + 2]); // the one after it, while animating
  if (!a) return null;
  return { a, b: b || null, f: b ? THREE.MathUtils.clamp((moment - ms[i]) / (ms[next] - ms[i]), 0, 1) : 0 };
}
// The model's visibility (m) at grid coordinates (as the data's lons and lats), at the shown moment; NaN: not known
function fogVisibilityAt(x, y) {
  const now = fogNow();
  if (!now) return NaN;
  const a = visibilityAt(now.a, x, y), b = now.b ? visibilityAt(now.b, x, y) : NaN;
  return b === b && a === a ? Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * now.f) : a;
}
// The airfields within the field, as dots on the ground: the large airports larger than the medium ones, light
// where the air is clear, yellow where the model has mist on them (a visibility below MIST_M at the shown moment)
// and red where it has fog (below FOG_M).
// Hovering one names it, with its visibility. The list is fetched once, when fog and mist are first shown.
// The colours of fog and mist on the map, as they show (the legend in the view is made from the same)
const FOG_LOOK = { mistLine: 0xffe07a, fogLine: 0xff7a33, airfield: 0xc7ebff, airfieldMist: 0xffd633, airfieldFog: 0xff2a1f };
const fogColour = Object.fromEntries(Object.entries(FOG_LOOK).map(([name, hex]) => [name, new THREE.Color(hex)])); // as the shaders count
const AIRFIELD = { px: [6, 9], near: 10 };
// The legend at the right of the view, while fog and mist are shown
{
  const css = (hex) => `#${hex.toString(16).padStart(6, '0')}`;
  $('fogLegend').innerHTML = `
    <div><i class="layer"></i>mist … fog</div>
    <div><i class="line" style="border-color:${css(FOG_LOOK.mistLine)}"></i>mist: visibility 5 km</div>
    <div><i class="line" style="border-color:${css(FOG_LOOK.fogLine)}"></i>fog: visibility 1 km</div>
    <div><i class="dot" style="background:${css(FOG_LOOK.airfield)}"></i>airfield</div>
    <div><i class="dot" style="background:${css(FOG_LOOK.airfieldMist)}"></i>airfield in mist</div>
    <div><i class="dot" style="background:${css(FOG_LOOK.airfieldFog)}"></i>airfield in fog</div>`;
}
const airfields = { all: null, shown: [], points: [] };
let airfieldDot = null;
function airfieldDotTexture() {
  if (airfieldDot) return airfieldDot;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const ctx = c.getContext('2d');
  ctx.beginPath();
  ctx.arc(32, 32, 30, 0, 2 * Math.PI);
  ctx.fillStyle = '#10161c'; // a dark rim, so the dot stands out on the map and on the fog
  ctx.fill();
  ctx.beginPath();
  ctx.arc(32, 32, 21, 0, 2 * Math.PI);
  ctx.fillStyle = '#ffffff'; // takes the colour of the airfield
  ctx.fill();
  airfieldDot = new THREE.CanvasTexture(c);
  airfieldDot.colorSpace = THREE.SRGBColorSpace;
  return airfieldDot;
}
function buildAirfields(field, z) {
  airfields.shown = [];
  airfields.points = [];
  if (airfields.all === null) {
    airfields.all = false; // being fetched
    fetchJSON(AIRFIELDS_URL, { retries: 0 }).then((list) => {
      airfields.all = list;
      fog.built = null; // the layer is made again, with them
      requestRender();
    }, (e) => console.warn(e));
  }
  if (!airfields.all) return;
  const g = state.grid, { lon0, lat0, kx, ky } = state.geo, out = [];
  for (const large of [0, 1]) {
    const pos = [], these = [];
    for (const [lon, lat, isLarge, code, name] of airfields.all) {
      if (isLarge !== large) continue;
      const [gx, gy] = g.proj ? g.proj.toRot(lon, lat) : [lon, lat]; // grid coordinates
      if (!(gx >= field.lons[0] && gx <= field.lons.at(-1) && gy >= field.lats[0] && gy <= field.lats.at(-1))) continue;
      const x = (gx - lon0) * kx, y = (gy - lat0) * ky;
      if (globe) globe.place(x, y, z, out);
      else { out[0] = x; out[1] = y; out[2] = z; }
      pos.push(out[0], out[1], out[2]);
      these.push({ gx, gy, lon, lat, code, name, m: NaN });
    }
    if (!these.length) continue;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(pos.length), 3));
    const points = new THREE.Points(geom, new THREE.PointsMaterial({
      size: AIRFIELD.px[large], sizeAttenuation: false, vertexColors: true, map: airfieldDotTexture(), alphaTest: 0.4, transparent: true, depthWrite: false, fog: false,
    }));
    points.renderOrder = 2 + large; // the large ones over the others
    points.layers.set(OVER_VOLUMES); // drawn at the end, over the clouds (see drawOverVolumes)
    points.userData.airfields = these;
    fogGroup.add(points);
    airfields.points.push(points);
    airfields.shown.push(...these);
  }
}
// Their colours, by the model's visibility on them at the shown moment
function colourAirfields() {
  for (const points of airfields.points) {
    const colour = points.geometry.getAttribute('color');
    points.userData.airfields.forEach((a, n) => {
      a.m = fogVisibilityAt(a.gx, a.gy);
      const c = a.m < FOG_M ? fogColour.airfieldFog : a.m < MIST_M ? fogColour.airfieldMist : fogColour.airfield;
      colour.setXYZ(n, c.r, c.g, c.b);
    });
    colour.needsUpdate = true;
  }
}
// The airfield under the mouse (within AIRFIELD.near pixels of its dot, the nearest), or null
const airfieldTmp = { p: new THREE.Vector3(), c: new THREE.Vector3() };
function airfieldUnderPointer() {
  if (!fogGroup.visible) return null;
  const { p, c } = airfieldTmp, w = canvas.clientWidth / 2, h = canvas.clientHeight / 2;
  let best = null, bestPx = AIRFIELD.near;
  for (const points of airfields.points) {
    const pos = points.geometry.getAttribute('position');
    points.userData.airfields.forEach((a, n) => {
      p.fromBufferAttribute(pos, n).applyMatrix4(points.matrixWorld);
      // On the globe: not those beyond the horizon (the Earth is in front of them)
      if (globe && c.fromArray(globe.centre).sub(p).dot(camera.position.clone().sub(p)) > 0) return;
      p.project(camera);
      if (p.z > 1 || p.z < -1) return;
      const px = Math.hypot((p.x - pointer.x) * w, (p.y - pointer.y) * h);
      if (px < bestPx) { bestPx = px; best = a; }
    });
  }
  return best;
}
// What the mouse is over on the ground while fog and mist are shown: the lines of the read-out, or null
function fogUnderPointer() {
  if (!fogOn() || !fogGroup.visible || !fog.mesh) return null;
  const visibility = (m) => (m === m ? `visibility ${visibilityText(m)}${m < 15000 ? ` (${visibilityName(m)})` : ''}` : 'visibility not known');
  const a = airfieldUnderPointer();
  if (a) return [`<b>${a.code}</b> ${a.name}`, visibility(a.m), `${fmt(a.lon, 3)}°E ${fmt(a.lat, 3)}°N`];
  raycaster.setFromCamera(pointer, camera);
  const hit = raycaster.intersectObject(fog.mesh, false)[0];
  if (!hit) return null;
  const g = state.grid, { lon0, lat0, kx, ky } = state.geo, q = hit.point;
  const [fx, fy] = globe ? (({ x, y }) => [x, y])(globe.unplace(q.x, q.y, q.z)) : [q.x, q.y];
  const gx = lon0 + fx / kx, gy = lat0 + fy / ky;
  const [lon, lat] = g.proj ? g.proj.toGeo(gx, gy) : [gx, gy];
  const m = fogVisibilityAt(gx, gy);
  return m === m ? [`<b>${visibility(m)}</b> at the ground`, `${fmt(lon, 3)}°E ${fmt(lat, 3)}°N`] : null;
}
function hideFog() {
  fogGroup.visible = false;
  $('fogLegend').hidden = true;
  fog.km = 0;
}
// Every frame: the model's visibility at the camera (for the haze), and the layer on the ground
function updateFog() {
  if (!fogOn() || !state.grid || !state.geo) { hideFog(); return; }
  fog.km = FOG.clear; // until the model says otherwise
  // The collection with the visibility, beside the open one
  const url = surfaceCollectionUrl(state.collectionUrl);
  if (url !== fog.url) {
    Object.assign(fog, { url, about: null });
    fog.fields.clear();
    if (url) fogAbout(url).then((about) => { if (fog.url === url) { fog.about = about; requestRender(); } });
    else fog.about = false;
  }
  if (!fog.about) {
    fogGroup.visible = false; $('fogLegend').hidden = true;
    if (fog.about === false && fog.told !== state.collectionUrl) {
      fog.told = state.collectionUrl;
      setStatus(`No fog and mist: this model's visibility was not found${url ? ` (${url})` : ' (no collection of near-surface fields beside this one)'}`, true);
    }
    return;
  }
  const now = fogNow();
  if (!now) { fogGroup.visible = false; $('fogLegend').hidden = true; return; }
  // Around the camera: the model's visibility there while the camera is low, the clear air's from higher up
  const g = state.grid, { lon0, lat0, kx, ky } = state.geo, p = camera.position;
  const [fx, fy] = globe ? (({ x, y }) => [x, y])(globe.unplace(p.x, p.y, p.z)) : [p.x, p.y];
  const m = fogVisibilityAt(lon0 + fx / kx, lat0 + fy / ky);
  if (m === m) {
    const eye = Math.max((altitudeOf(p) - groundUnder(p)) / heightStretch(), 0);
    const inFog = 1 - THREE.MathUtils.smoothstep(eye, FOG.inside, FOG.above);
    // The model stops at 50 km: from 30 km on the air counts as ever clearer, up to the clear air's
    const km = m / 1000, model = km < 30 ? km : 30 + (FOG.clear - 30) * Math.min(1, (km - 30) / 20);
    fog.km = Math.max(FOG.lowest, Math.exp(Math.log(FOG.clear) + (Math.log(model) - Math.log(FOG.clear)) * inFog));
  }
  // On the ground: a layer over the area of the field, its picture that of the shown moment
  const { a, b, f } = now, built = [state.geo, globe, a.nx, a.ny, a.lons[0], a.lons.at(-1), a.lats[0], a.lats.at(-1)];
  if (!fog.built || built.some((v, n) => v !== fog.built[n])) {
    fog.built = built;
    disposeChildren(fogGroup);
    fog.tex?.dispose();
    fog.tex = new THREE.DataTexture(new Uint8Array(a.nx * a.ny * 4), a.nx, a.ny, THREE.RGBAFormat);
    fog.tex.magFilter = fog.tex.minFilter = THREE.LinearFilter;
    fog.tex.colorSpace = THREE.SRGBColorSpace;
    // From the first to the last point of the field: half a point in from the edges of its picture
    fog.tex.offset.set(0.5 / a.nx, 0.5 / a.ny);
    fog.tex.repeat.set(1 - 1 / a.nx, 1 - 1 / a.ny);
    const x0 = (a.lons[0] - lon0) * kx, x1 = (a.lons.at(-1) - lon0) * kx, y0 = (a.lats[0] - lat0) * ky, y1 = (a.lats.at(-1) - lat0) * ky;
    const z = state.geo.zmin - layerSize() * FOG_BELOW, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const plane = globe ? new THREE.PlaneGeometry(x1 - x0, y1 - y0, 96, 96) : new THREE.PlaneGeometry(x1 - x0, y1 - y0);
    const pos = plane.attributes.position, out = [];
    for (let n = 0; n < pos.count; n++) {
      if (globe) globe.place(cx + pos.getX(n), cy + pos.getY(n), z, out);
      else { out[0] = cx + pos.getX(n); out[1] = cy + pos.getY(n); out[2] = z; }
      pos.setXYZ(n, out[0], out[1], out[2]);
    }
    plane.computeBoundingSphere();
    const mat = new THREE.MeshBasicMaterial({ map: fog.tex, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    // A line on the ground around the mist (where the visibility is MIST_M) and another around the fog within it
    // (FOG_M): where the layer hides that much, a pixel and a half wide at any distance, in colours of their own
    // (not the layer's, which follows the light)
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', /* glsl */ `#include <map_fragment>
        #ifdef USE_MAP
          float fogHides = texture2D(map, vMapUv).a;
          float fogPerPixel = max(fwidth(fogHides), 1e-5);
          float mistLine = 1.0 - smoothstep(0.75, 1.75, abs(fogHides - ${MIST_HIDES.toFixed(4)}) / fogPerPixel);
          float fogLine = 1.0 - smoothstep(0.75, 1.75, abs(fogHides - ${FOG_HIDES.toFixed(4)}) / fogPerPixel);
          vec3 fogLineColour = mix(vec3(${fogColour.mistLine.toArray().map((v) => v.toFixed(4)).join(', ')}), vec3(${fogColour.fogLine.toArray().map((v) => v.toFixed(4)).join(', ')}), step(mistLine, fogLine)); // mist: yellow, fog: orange
          float fogLines = max(mistLine, fogLine);
          diffuseColor.rgb = mix(diffuseColor.rgb, fogLineColour, fogLines);
          diffuseColor.a = max(diffuseColor.a, 0.95 * fogLines);
        #endif`);
    };
    fog.mesh = new THREE.Mesh(plane, mat);
    fog.mesh.renderOrder = 1; // before the volumes
    fogGroup.add(fog.mesh);
    fog.shownA = null; // its picture is still to be made
    buildAirfields(a, z);
  }
  const step = b ? Math.round(f * 100) : 0; // a hundred pictures from the one time to the next
  if (a !== fog.shownA || b !== fog.shownB || step !== fog.shownStep) {
    Object.assign(fog, { shownA: a, shownB: b, shownStep: step });
    fogPicture(fog.tex.image.data, a, b, f);
    fog.tex.needsUpdate = true;
    colourAirfields();
  }
  // In the light of the time, as the haze is: white by day, dim at night
  if (realLight.on) fog.mesh.material.color.copy(realLight.haze).lerp(fogDay, 0.35);
  else fog.mesh.material.color.copy(HAZE_NIGHT).lerp(fogDay, sunState.dir ? skyDomeMaterial.uniforms.daylight.value : 1);
  fogGroup.visible = true;
  $('fogLegend').hidden = false;
}

// One frame of the view at the time now of the app's clock (see appNow). movieDt: for a frame of a movie, the time
// since the frame before it in seconds (the real time otherwise); a movie frame is always drawn, with all its pixels.
function drawFrame(now, movieDt = null) {
  const frameStart = performance.now(), wasDrawing = fpsStats.drawing;
  fpsStats.drawing = false; // until this frame is drawn
  updateFps(frameStart);
  const dt = movieDt ?? Math.min(flyClock.getDelta(), 0.1); // capped, so a stalled frame does not jump far
  fly(dt);
  const walking = walkStep(dt);
  const touring = updateTour(dt);
  // While flying or walking the keys have the camera, while looking around the mouse without the orbit controls
  const lifted = orbitLift(dt);
  const cameraMoved = (flight.active || walk.active || look.active || tour.plane ? false : controls.update()) || lifted;
  if (!flight.active && !walk.active) keepAboveGround();
  updateFlightInfo(now);
  updateMinimap(now);
  updateCompass(now);
  syncMoveMode();
  streamlines.update(dt);
  const skyMoving = advanceSkyClock(now);
  const flying = flight.active && (flyKeys.size > 0 || flightMoving());
  if (movieDt != null) { /* the pixels of the movie, see recordMovie */ } else if (cameraMoved || touring || flying || walking) movingFrame(now);
  else stillFrame();
  if (movieDt == null && !(cameraMoved || touring || flying || walking || skyMoving || streamlines.object.visible || pickPending || renderFrames > 0)) {
    smoothIdle();
    return;
  }
  if (renderFrames > 0) renderFrames--;
  if (globe) fitClipPlanes();
  else fitFlatNear();
  sizeLabels();
  updateRealLight(); // before the haze and the sky, which take their colours from it
  updateFog(); // the model's visibility where the camera is, before the haze that follows it
  updateHaze(); // before the sky, which is seen through it
  updateSkyObjects();
  if (state.volume && volumeGroup.visible) updateVolumeCamera(state.volume.mesh, camera);
  updateLayerCameras();
  if (pickPending) {
    pickPending = false;
    pick();
  }
  drawView(now);
  keepShaderPrograms();
  updatePlayhead();
  countFrame(frameStart, performance.now(), wasDrawing);
}
renderer.setAnimationLoop(() => {
  if (!movie.active) drawFrame(appNow()); // a movie draws its own frames
});

// ---------------------------------------------------------------- movie
// Record movie (Movie in the panel): what the view shows from now on (flying around, the animation over time, your
// own flying) as an MP4, frame by frame. The app's clock goes a frame of the movie at a time (see appNow), and
// every frame is drawn with all its pixels, however long that takes, and only once the data it needs is there: so
// the movie is smooth where the view is not. A minute of movie is a minute of the view at its usual speed.
// Size: the view's pixels, or the view at another number of pixels high (the renderer's pixel ratio; the page
// keeps its layout). The clock, the compass, the speed and height and the minimap are laid over the frame from
// their own canvases, with the background they have in the page; the texts of the page are not in the movie.
const even = (v) => Math.max(2, Math.floor(v / 2) * 2);
const moviePixelRatio = () => {
  const high = Number($('movieSize').value); // pixels high, or NaN: as the view
  return high ? high / Math.max($('view').clientHeight, 1) : Math.min(window.devicePixelRatio, 2);
};
function movieSizeInfo() {
  const view = $('view'), ratio = moviePixelRatio();
  const frames = Number($('movieLength').value) * Number($('movieFps').value);
  $('movieInfo').textContent = `${even(view.clientWidth * ratio)}×${even(view.clientHeight * ratio)} pixels, ${frames.toLocaleString()} frames`;
}
for (const id of ['movieSize', 'movieLength', 'movieFps']) $(id).addEventListener('change', movieSizeInfo);
new ResizeObserver(() => { if (!movie.active) movieSizeInfo(); }).observe($('view'));

// The frame as the movie has it: the view, and over it the instruments that are shown
const MOVIE_OVERLAYS = ['minimap', 'compass', 'ledClock', 'ledFlight'];
function composeMovieFrame(ctx, width, height, overlays) {
  ctx.drawImage(canvas, 0, 0, width, height, 0, 0, width, height);
  if (!overlays) return;
  const view = canvas.getBoundingClientRect(), k = canvas.width / Math.max(view.width, 1);
  for (const id of MOVIE_OVERLAYS) {
    const el = $(id), r = el.getBoundingClientRect();
    if (!el.width || !el.height || !r.width || !r.height) continue; // not shown
    // Its background in the page: its own, or that of the box it is in (the minimap)
    for (const boxEl of [el, el.parentElement]) {
      const style = getComputedStyle(boxEl), b = boxEl.getBoundingClientRect();
      if (boxEl === canvas.parentElement || !/\d/.test(style.backgroundColor) || /^rgba\(.*, 0\)$/.test(style.backgroundColor)) continue;
      ctx.fillStyle = style.backgroundColor;
      ctx.beginPath();
      ctx.roundRect((b.left - view.left) * k, (b.top - view.top) * k, b.width * k, b.height * k, (parseFloat(style.borderTopLeftRadius) || 0) * k);
      ctx.fill();
      break;
    }
    ctx.drawImage(el, (r.left - view.left) * k, (r.top - view.top) * k, r.width * k, r.height * k);
  }
}

const realSleep = (ms) => new Promise((res) => setTimeout(res, ms));
const fmtDuration = (sec) => (sec >= 90 ? `${Math.round(sec / 60)} min` : `${Math.max(1, Math.round(sec))} s`);
async function recordMovie() {
  if (movie.active || !state.geo) return;
  const fps = Number($('movieFps').value), total = Math.round(Number($('movieLength').value) * fps);
  const info = (text, isError = false) => { $('movieInfo').textContent = text; $('movieInfo').classList.toggle('error', isError); };
  let encoder = null, width = 0, height = 0, frames = 0, blob = null;
  const started = performance.now();
  $('movieRecord').textContent = 'Stop and save';
  $('movieCancel').disabled = false;
  try {
    // The view at the pixels of the movie (Smooth and Faster while moving are not used: see drawFrame, drawView)
    setRenderScale(1);
    renderer.setPixelRatio(moviePixelRatio());
    width = even(canvas.width);
    height = even(canvas.height);
    info(`Starting a movie of ${width}×${height} pixels…`);
    const { createMovieEncoder } = await import('./movie.js');
    encoder = await createMovieEncoder({ width, height, fps });
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d', { alpha: false });
    const overlays = $('movieHud').checked;
    movie.now = appNow();
    movie.stop = null;
    movie.active = true;
    let shown = 0;
    for (; frames < total && !movie.stop; frames++) {
      movie.now += 1000 / fps;
      for (const res of movie.waiters.splice(0)) res(); // the animation takes its step for this moment
      await realSleep(0); // and whatever follows from it; the page stays usable
      // The data of the next time is still loading: the movie waits there, its clock stands still
      while (anim.playing && anim.loading && !movie.stop) {
        info(`Frame ${frames + 1} of ${total}: waiting for the data of the next time…`);
        await realSleep(30);
      }
      if (movie.stop) break;
      drawFrame(movie.now, 1 / fps);
      composeMovieFrame(ctx, width, height, overlays); // now: the view's picture is gone after this turn
      await encoder.add(out, frames);
      const t = performance.now();
      if (t - shown > 300) {
        shown = t;
        const rate = (frames + 1) / ((t - started) / 1000);
        info(`Frame ${frames + 1} of ${total} (${Math.round(((frames + 1) / total) * 100)}%) · ${rate.toFixed(1)} frames a second · about ${fmtDuration((total - frames - 1) / rate)} left`);
      }
    }
    if (movie.stop !== 'cancel' && frames > 0) {
      info(`Writing the movie of ${frames} frames…`);
      blob = await encoder.finish();
    } else {
      encoder.cancel();
    }
  } catch (e) {
    console.error(e);
    encoder?.cancel();
    info(`No movie: ${e.message}`, true);
    setStatus(`No movie: ${e.message}`, true);
    frames = -1;
  } finally {
    // Back to the real clock, from where the movie's ended, and to the view's own pixels
    if (movie.active) clockOffset = performance.now() - movie.now;
    movie.active = false;
    for (const res of movie.waiters.splice(0)) res();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    $('movieRecord').textContent = 'Record movie';
    $('movieCancel').disabled = true;
    requestRender();
  }
  if (blob) {
    const d = new Date(), two = (v) => String(v).padStart(2, '0'); // named by the local date and time
    const name = `edr-3d-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}.mp4`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    const text = `Movie saved as ${name}: ${(frames / fps).toFixed(frames % fps ? 1 : 0)} s, ${width}×${height} pixels, ${(blob.size / 1e6).toFixed(1)} MB, made in ${fmtDuration((performance.now() - started) / 1000)}`;
    info(text);
    setStatus(text);
  } else if (frames >= 0) {
    info('Movie cancelled');
  }
}
$('movieRecord').addEventListener('click', () => {
  if (movie.active) movie.stop = 'save';
  else recordMovie();
});
$('movieCancel').addEventListener('click', () => { if (movie.active) movie.stop = 'cancel'; });

// ---------------------------------------------------------------- helpers

const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '–');

// The status line in the panel. An error also shows in the view, where it is seen without scrolling the panel to
// the status line, with Try again when the action can be repeated (retry). It stays until it is closed or the next
// action starts (hideError).
let retryAction = null;
function setStatus(msg, isError = false, { retry = null } = {}) {
  $('status').textContent = msg;
  $('status').classList.toggle('error', isError);
  if (!isError) return;
  $('viewErrorText').textContent = msg;
  retryAction = retry;
  $('viewErrorRetry').hidden = !retry;
  $('viewError').hidden = false;
}
function hideError() {
  $('viewError').hidden = true;
  retryAction = null;
}
$('viewErrorClose').addEventListener('click', hideError);
$('viewErrorRetry').addEventListener('click', () => {
  const again = retryAction;
  hideError();
  again?.();
});

function option(value, text) {
  const o = document.createElement('option');
  o.value = value;
  o.textContent = text;
  return o;
}

const vscale = () => Number($('vscale').value) || 1; // ×1 (true scale) … ×100 (Vertical scale)

function paramUnit(id) {
  const u = state.collection?.parameter_names?.[id]?.unit?.symbol;
  const s = typeof u === 'string' ? u : u?.value;
  return s === 'C' ? '°C' : s && s !== 'unknown' && s !== '-^-' ? s : '';
}


// A wind speed in the other units too, for the read-out under the mouse: knots, km/h and Beaufort (after its own
// unit, which is left out here). Beaufort by the whole knots, as the scale is defined: the lowest of forces 1 to 12.
// '' for other parameters, and for a unit that is not a speed.
const BEAUFORT_KT = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
function windSpeedAlso(value, unit, param) {
  if (!(value === value) || !/wind[-_ ]?(speed|gust)/i.test(param ?? '')) return '';
  const own = /kn|kt/i.test(unit) ? 'kt' : /km\s*\/?\s*h/i.test(unit) ? 'km/h' : /^m\s*(\/|\s|\.)?\s*s/i.test(unit) ? 'm/s' : null;
  if (!own) return '';
  const kt = value * { kt: 1, 'km/h': 1 / 1.852, 'm/s': 1 / 0.514444 }[own];
  const bft = BEAUFORT_KT.filter((lowest) => Math.round(kt) >= lowest).length;
  return `${own === 'kt' ? '' : ` · ${fmt(kt, 1)} kt`}${own === 'km/h' ? '' : ` · ${fmt(kt * 1.852, 0)} km/h`} · ${bft} Bft`;
}

const lerpArr = (arr, f) => {
  const i = Math.max(0, Math.min(arr.length - 1, Math.floor(f)));
  const n = Math.min(arr.length - 1, i + 1);
  return arr[i] + (arr[n] - arr[i]) * (f - i);
};

function sampleField(field, fi, fj, fk) {
  const { nx, ny, nz } = state.grid;
  const i0 = Math.max(0, Math.min(nx - 2, Math.floor(fi))), j0 = Math.max(0, Math.min(ny - 2, Math.floor(fj)));
  const k0 = Math.max(0, Math.min(nz - 2, Math.floor(fk)));
  const tx = fi - i0, ty = fj - j0, tz = nz > 1 ? fk - k0 : 0;
  let v = 0;
  for (let c = 0; c < 8; c++) {
    const di = c & 1, dj = (c >> 1) & 1, dk = (c >> 2) & 1;
    const k = Math.min(nz - 1, k0 + dk);
    const w = (di ? tx : 1 - tx) * (dj ? ty : 1 - ty) * (dk ? tz : 1 - tz);
    if (w) v += w * field[(k * ny + j0 + dj) * nx + i0 + di];
  }
  return v;
}

function disposeChildren(group) {
  requestRender(); // every rebuild of scene content starts here
  for (const o of [...group.children]) {
    group.remove(o);
    o.geometry?.dispose();
    if (o.material && o.material !== sliceMaterial) {
      if (!Object.values(state.mapTex).some((entry) => entry.tex === o.material.map)) o.material.map?.dispose();
      o.material.dispose();
    }
  }
}

// ---------------------------------------------------------------- metadata

async function loadCollection(collectionUrl, prefer = {}) {
  stopAnimation(); // its list of times belongs to the old collection
  setStatus('Loading collection metadata…');
  const url = collectionUrl.trim().replace(/\/+$/, '');
  // The instances are asked at the same time as the collection, not after it: the cube requests start sooner
  const instances = fetchJSON(`${url}/instances`, { retries: 0 }).then((json) => json.instances || [], () => []); // [] = collection without instances
  state.collection = await fetchJSON(url);
  state.collectionUrl = url;
  const sel = $('parameter');
  sel.innerHTML = '';
  for (const [id, p] of Object.entries(state.collection.parameter_names || {})) {
    const unit = paramUnit(id);
    sel.append(option(id, `${p.label || id}${unit ? ` [${unit}]` : ''}`));
  }
  const wind = windPairOf(state.collection);
  if (wind) {
    const unit = paramUnit(wind.speed);
    sel.append(option(WIND_OPTION, `Wind: speed + direction, with streamlines${unit ? ` [${unit}]` : ''}`));
  }
  if (cloudPairOf(state.collection)) sel.append(option(CLOUD_OPTION, 'Clouds: cloud fraction from temperature + dew point [%]'));
  if (cloudPairOf(state.collection) && wind) sel.append(option(CLOUD_WIND_OPTION, 'Clouds moving with the wind: from temperature + dew point + wind [%]'));
  if (prefer.parameter) {
    // Servers spell the same parameter as wind_speed_ml or wind-speed-ml
    const norm = (id) => id.toLowerCase().replace(/[-_]/g, '');
    const match = [...sel.options].map((o) => o.value).find((id) => id === prefer.parameter || norm(id) === norm(prefer.parameter));
    if (match) sel.value = match;
  }

  state.native = nativeCubeCrs(state.collection);
  const csel = $('gridCrs');
  csel.innerHTML = '';
  csel.append(option('', 'EPSG:4326 (resampled to lon/lat)'));
  if (state.native) {
    const { crs, proj } = state.native;
    csel.append(option(crs, `${crs}: ${proj.label}, no resampling`));
  }
  // Native grid by default when offered; an explicit EPSG:4326 / CRS84 (or '') keeps lon/lat.
  csel.value = state.native && (prefer.crs == null || prefer.crs === state.native.crs) ? state.native.crs : '';
  csel.disabled = !state.native;
  syncViewControls();

  const previousKind = state.vertical?.kind, previousValues = state.vertical?.values.join();
  state.vertical = verticalOf(state.collection);
  const vals = state.vertical.values;
  if (vals.length) {
    for (const id of ['levelFrom', 'levelTo']) {
      $(id).min = Math.min(...vals);
      $(id).max = Math.max(...vals);
      $(id).step = vals.every(Number.isInteger) ? 1 : 'any'; // heights like 0.125 km
    }
    // Another set of levels (e.g. pressure instead of model levels): select all of them
    if (previousKind !== state.vertical.kind || previousValues !== vals.join()) {
      $('levelFrom').value = Math.min(...vals);
      $('levelTo').value = Math.max(...vals);
    }
  }
  // Pressure-altitude placement is for model levels; pressure and height levels are placed by their value
  $('vmode').disabled = state.vertical.kind !== 'level';
  // (no title of its own for model levels: an empty one would hide the label's, which explains the choices)
  if (state.vertical.kind !== 'level') $('vmode').title = `The ${state.vertical.label} are placed at their height`;
  else $('vmode').removeAttribute('title');

  const isel = $('instance');
  isel.innerHTML = '';
  state.instances = await instances;
  isel.append(option('', '(collection, no instance)'));
  for (const inst of state.instances) isel.append(option(inst.id, inst.id));
  isel.value = state.instances.some((i) => i.id === prefer.instance) ? prefer.instance : state.instances[0]?.id ?? '';
  if (prefer.instance && isel.value !== prefer.instance) {
    setStatus(`Instance ${prefer.instance} not available, using ${isel.value || 'collection'}`);
  }
  showCollectionNeighbours(url); // in the background
  instanceDocs.clear(); // a reloaded collection can have new or longer runs
  await updateDatetimes(prefer.datetime);
}

// Instance documents by URL. The /instances list of the KNMI server gives every run the same times, so the
// times come from the document of the instance itself (…/instances/{id}), which has the right ones.
const instanceDocs = new Map();

async function instanceTimes(instanceId) {
  const listed = state.instances.find((i) => i.id === instanceId);
  if (!listed) return parseTemporalValues(state.collection?.extent?.temporal?.values || []);
  const url = `${state.collectionUrl}/instances/${encodeURIComponent(instanceId)}`;
  if (!instanceDocs.has(url)) {
    try {
      instanceDocs.set(url, await fetchJSON(url, { retries: 0 }));
    } catch (e) {
      console.warn('Could not read instance document, using the instance list', e);
      instanceDocs.set(url, listed);
    }
  }
  const doc = instanceDocs.get(url);
  const times = parseTemporalValues((doc?.extent?.temporal?.values ? doc : listed)?.extent?.temporal?.values || []);
  // A run does not forecast its own past. The KNMI server sometimes gives a run (e.g. the newest, while it is
  // being published) the times of the whole collection, starting days before the run: drop those, if any remain.
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(instanceId);
  if (!m) return times;
  const runTime = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const ahead = times.filter((t) => Date.parse(t) > runTime);
  return ahead.length ? ahead : times;
}

// Fills the time list for the selected instance. Loads wait for state.timesReady, so they never combine a run
// with a time of the previous run while its times are still being read.
function updateDatetimes(prefer) {
  const sel = $('datetime');
  const keep = prefer ? toIso(Date.parse(prefer)) : sel.value;
  if (!instanceDocs.has(`${state.collectionUrl}/instances/${encodeURIComponent($('instance').value)}`) && state.instances.length) {
    sel.innerHTML = '';
    sel.append(option('', 'loading times…'));
    syncViewControls();
  }
  state.timesReady = fillDatetimes(keep);
  return state.timesReady;
}

async function fillDatetimes(current) {
  const instanceId = $('instance').value;
  const times = await instanceTimes(instanceId);
  if ($('instance').value !== instanceId) return; // another instance was chosen meanwhile
  const sel = $('datetime');
  sel.innerHTML = '';
  for (const t of times) sel.append(option(t, t.replace('T', ' ').replace(':00Z', 'Z')));
  if (times.includes(current)) sel.value = current;
  syncViewControls();
}

// ---------------------------------------------------------------- loading

function readBBox() {
  const b = ['bboxW', 'bboxS', 'bboxE', 'bboxN'].map((id) => Number($(id).value));
  if (b.some((v) => !Number.isFinite(v)) || b[0] >= b[2] || b[1] >= b[3]) throw new Error('Invalid bounding box');
  return b;
}

// What the scene geometry depends on, apart from the values: when this is unchanged the camera can stay
// The same area of the same grid, maybe with another horizontal or vertical step: the camera can stay (the levels
// range does not matter: model levels fill the same box height, other levels are at their own height)
function sameArea(a, b) {
  if (a.crs !== b.crs || a.vmode !== b.vmode || a.vkind !== b.vkind) return false;
  const near = (a0, a1, b0, b1) => {
    const tol = Math.abs(a1 - a0) * 0.03; // a few cells at another step
    return Math.abs(a0 - b0) <= tol && Math.abs(a1 - b1) <= tol;
  };
  return near(a.lons[0], a.lons.at(-1), b.lons[0], b.lons.at(-1)) && near(a.lats[0], a.lats.at(-1), b.lats[0], b.lats.at(-1));
}

// Takes note of where the camera and its orbit point are on the Earth (from the scene as it is); the function
// returned puts them there again in the new scene
function scenePlaces(geo, oldGlobe) {
  const points = [camera.position, controls.target];
  const where = points.map((p) => {
    if (oldGlobe) return oldGlobe.unplace(p.x, p.y, p.z); // { lon, lat, height (unscaled) }
    const gx = geo.lon0 + p.x / geo.kx, gy = geo.lat0 + p.y / geo.ky; // grid coordinates
    return { gx, gy, z: p.z };
  });
  return () => {
    points.forEach((p, n) => {
      const w = where[n];
      if (globe) p.fromArray(globe.placeLonLat(w.lon, w.lat, w.height * globe.vscale));
      else {
        const { lon0, lat0, kx, ky } = state.geo;
        p.set((w.gx - lon0) * kx, (w.gy - lat0) * ky, w.z);
      }
    });
    if (walk.active) {
      levelHeading();
      walk.falling = true; // onto the ground of the new scene
    }
    requestRender();
  };
}

const viewKey = (g) => [g.lons[0], g.lons.at(-1), g.lats[0], g.lats.at(-1), g.nx, g.ny, g.levels[0], g.levels.at(-1), g.vmode, g.crs].join();

// The cube request for the panel settings, optionally for another time. Throws on invalid input.
function buildRequest(datetime = $('datetime').value) {
  const selection = $('parameter').value;
  // Derived wind: speed is the field shown, the direction comes along for the streamlines
  const wind = selection === WIND_OPTION ? windPairOf(state.collection) : null;
  if (selection === WIND_OPTION && !wind) throw new Error('This collection has no wind speed and direction');
  // Derived clouds: temperature and dew point are loaded, the cloud fraction computed from them is shown
  const cloud = isCloudOption(selection) ? cloudPairOf(state.collection) : null;
  if (isCloudOption(selection) && !cloud) throw new Error('This collection has no air temperature and dew point');
  // Clouds moving with the wind: the wind comes along, for the in-between frames of an animation
  const advect = selection === CLOUD_WIND_OPTION ? windPairOf(state.collection) : null;
  if (selection === CLOUD_WIND_OPTION && !advect) throw new Error('This collection has no wind speed and direction');
  if (advect) {
    const unit = paramUnit(advect.speed);
    advect.toMs = /kn|kt/i.test(unit) ? 0.514444 : /km\s*\/?\s*h/i.test(unit) ? 1 / 3.6 : 1; // m/s per unit of the speed
  }
  const param = wind ? wind.speed : cloud ? CLOUD_PARAM : selection;
  const vmode = $('vmode').value;
  const pressureParam = pressureParamOf(state.collection);
  const pressureMode = vmode === 'pressure' && (state.vertical?.kind ?? 'level') === 'level';
  let params = [...(cloud ? [cloud.t, cloud.td] : [param]), ...(wind ? [wind.dir] : []), ...(advect ? [advect.speed, advect.dir] : []), ...(pressureMode && param !== pressureParam ? [pressureParam] : [])];
  // The parameters of the extra layers (see Extra layers) come along, when they are of this collection
  for (const layer of state.layers) {
    if (state.collection?.parameter_names?.[layer.param] && !params.includes(layer.param)) params = [...params, layer.param];
  }
  const crs = $('gridCrs').value;
  const proj = crs && state.native?.crs === crs ? state.native.proj : null;
  const levelFrom = Number($('levelFrom').value), levelTo = Number($('levelTo').value);
  if (!(levelFrom <= levelTo)) throw new Error('Level from must be ≤ level to');
  // The collection's level values within the range (top first), every n-th with a vertical step
  const vertical = state.vertical?.values.length ? state.vertical : { kind: 'level', values: [] };
  const levelStep = Number($('levelStep').value) || 1;
  const inRange = vertical.values.length
    ? vertical.values.filter((v) => v >= levelFrom && v <= levelTo)
    : Array.from({ length: Math.round(levelTo) - Math.round(levelFrom) + 1 }, (_, n) => Math.round(levelFrom) + n);
  const levels = inRange.filter((_, n) => n % levelStep === 0);
  if (!levels.length) throw new Error(`No ${vertical.label || 'levels'} between ${levelFrom} and ${levelTo}`);
  // The panel bbox is lon/lat; with a native crs the request bbox must be in native (rotated) coordinates
  const bbox = proj ? bboxToRot(proj, readBBox()) : readBBox();
  const stride = $('stride').value === 'auto' ? 'auto' : Number($('stride').value);
  const opts = {
    collectionUrl: state.collectionUrl || $('collectionUrl').value.trim(),
    instance: $('instance').value,
    datetime,
    bbox,
    crs: crs || undefined,
    levelFrom, levelTo, params, levels, levelStep,
    allLevels: vertical.values.length ? vertical.values : inRange,
    levelsPerRequest: Number($('levelsPerRequest').value) || 5,
    stride,
    concurrency: Number($('concurrency').value) || 6,
    angleParams: wind ? [wind.dir] : advect ? [advect.dir] : [], // averaged as unit vectors with a horizontal step
    // computed after loading (and averaging): °C, or K when the server says so (null: guessed from the values)
    derive: cloud ? { rh: { ...cloud, out: CLOUD_RH_PARAM, kelvin: { K: true, '°C': false }[paramUnit(cloud.t)] ?? null } } : undefined,
    resolution: serverResolution() ?? nativeResolution(proj, bbox, stride),
  };
  const vkind = vertical.kind;
  // Height per level: the heights of the loaded levels (see ensureLevelHeights); evenly spaced while they are not known
  const levelKm = vkind === 'level' && vmode === 'heights' ? levelHeightsOf(opts.collectionUrl, levels) : null;
  const vmodeUsed = vkind !== 'level' || (vmode === 'heights' && !levelKm) ? 'level' : vmode;
  const meta = { param, selection, wind, cloud, advect, vmode: vmodeUsed, levelKm, vkind, vkm: vertical.km, pressureParam, crs, proj, unit: cloud ? '%' : paramUnit(param), datetime, instance: opts.instance };
  // The key says what is loaded: the same for evenly spaced levels and for heights per level (no pressure field)
  return { opts, meta, key: JSON.stringify([opts.collectionUrl, opts.instance, datetime, opts.bbox, opts.crs, levels, params, opts.stride, opts.resolution, vmodeUsed === 'pressure' ? 'pressure' : 'level']) };
}

// "300x300" (or "300 × 300", "300,300") → [300, 300]; empty → null (the server's own grid)
function serverResolution() {
  const text = $('serverResolution').value.trim();
  if (!text) return null;
  const m = /^(\d+)\s*[x×*, ]\s*(\d+)$/i.exec(text);
  if (!m || +m[1] < 2 || +m[2] < 2) throw new Error(`Server resolution "${text}": use e.g. 300x300, or leave it empty`);
  return [+m[1], +m[2]];
}

// On a native grid of known size, a horizontal step is asked from the server (EDR resolution-x/-y): every n-th
// native cell instead of all of them, so much less to generate, send and parse. A server that does not support it
// sends every cell, and loadCube averages them as before. null: no step, or the native grid size is unknown.
function nativeResolution(proj, bbox, stride) {
  const native = state.native;
  if (!proj || !native?.bbox || !native?.cellsize) return null;
  const [gx0, gy0, gx1, gy1] = native.bbox, [cx, cy] = native.cellsize;
  const cellsX = Math.ceil((Math.min(bbox[2], gx1) - Math.max(bbox[0], gx0)) / cx - 1e-6);
  const cellsY = Math.ceil((Math.min(bbox[3], gy1) - Math.max(bbox[1], gy0)) / cy - 1e-6);
  if (!(cellsX > 0 && cellsY > 0)) return null;
  const step = stride === 'auto' ? Math.ceil(Math.sqrt((cellsX * cellsY) / MAX_POINTS_PER_LEVEL)) : Math.round(stride);
  return step > 1 ? [Math.ceil(cellsX / step), Math.ceil(cellsY / step)] : null;
}

// Loaded cubes, so animating or stepping back to a time does not load it again. Oldest used are dropped first.
const FRAME_CACHE_BYTES = 3 * 1024 * 1024 * 1024;
const frameCache = new Map(); // key → grid, in order of use
const framesLoading = new Map(); // key → promise of grid
let frameCacheBytes = 0;
const gridBytes = (g) => Object.values(g.data).reduce((sum, a) => sum + a.byteLength, 0);

function cachedFrame(key) {
  const grid = frameCache.get(key);
  if (grid) { frameCache.delete(key); frameCache.set(key, grid); }
  return grid;
}

function cacheFrame(key, grid) {
  if (frameCache.has(key)) frameCacheBytes -= gridBytes(frameCache.get(key));
  frameCache.delete(key);
  frameCache.set(key, grid);
  frameCacheBytes += gridBytes(grid);
  for (const [k, g] of frameCache) {
    if (frameCacheBytes <= FRAME_CACHE_BYTES || frameCache.size <= 2) break;
    if (g === state.grid) continue;
    frameCache.delete(k);
    frameCacheBytes -= gridBytes(g);
  }
}

// Cubes are loaded in workers (see cubeworker.js), so downloading and parsing the next times of an animation does
// not make the view stutter. Two of them: one can parse a time while the other downloads the next. Without
// workers (or when one fails to start) the cube is loaded on the main thread as before.
const cubeWorkers = (() => {
  try {
    return [0, 1].map(() => {
      const w = new Worker(new URL('./cubeworker.js', import.meta.url), { type: 'module' });
      w.jobs = new Map(); // id → { resolve, reject, onProgress, onUrl, opts, signal, done }
      w.addEventListener('message', ({ data: m }) => {
        const job = w.jobs.get(m.id);
        if (!job) return;
        if (m.type === 'url') job.onUrl?.(m.url);
        else if (m.type === 'progress') job.onProgress?.(m.progress);
        else if (m.type === 'done') job.done(null, m.grid);
        else if (m.type === 'error') job.done(Object.assign(new Error(m.error.message), m.error));
      });
      // The worker could not be started (e.g. an old cached module): its loads run on the main thread
      w.addEventListener('error', (e) => {
        console.warn('Cube worker failed, loading on the main thread', e.message || e);
        w.failed = true;
        for (const job of w.jobs.values()) loadCube(job.opts, job).then((g) => job.done(null, g), (err) => job.done(err));
      });
      return w;
    });
  } catch (e) {
    console.warn('No cube workers, loading on the main thread', e);
    return [];
  }
})();
let cubeJobId = 0;

// The local cache (Data → Local cache): its limit in bytes, 0 = off; remembered in this browser
const localCacheLimit = () => Number($('localCache').value) * 1024 * 1024;
let cacheInfoQueued = null, storedKeys = new Set(); // the request keys in the local cache
function updateLocalCacheInfo(delay = 300) {
  clearTimeout(cacheInfoQueued);
  cacheInfoQueued = setTimeout(async () => {
    try {
      const { count, bytes, keys } = await frameStoreUsage();
      storedKeys = keys;
      updateLoadBlocks();
      const limit = localCacheLimit(), allowed = limit > 0 ? await storeLimit(limit) : limit;
      $('localCacheInfo').textContent = (count ? `${count} time${count > 1 ? 's' : ''}, ${fmtBytes(bytes)}` : 'empty') +
        (allowed < limit ? ` (the browser allows up to ${fmtBytes(allowed)})` : '');
    } catch {
      $('localCacheInfo').textContent = 'not available';
    }
  }, delay);
}

function loadCubeOffThread(opts, { signal, onProgress, onUrl, key } = {}) {
  const workers = cubeWorkers.filter((w) => !w.failed);
  if (!workers.length) return loadCube(opts, { signal, onProgress, onUrl });
  const w = workers.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a)); // the least busy one
  const id = ++cubeJobId;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      w.postMessage({ type: 'abort', id });
      job.done(new DOMException('Aborted', 'AbortError'));
    };
    const job = {
      opts, signal, onProgress, onUrl,
      done: (err, grid) => {
        if (!w.jobs.has(id)) return; // already settled (aborted)
        w.jobs.delete(id);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(grid);
      },
    };
    w.jobs.set(id, job);
    signal?.addEventListener('abort', onAbort);
    w.postMessage({ type: 'load', id, opts, key, store: { limit: localCacheLimit() } });
  });
}

// While times are loading, the view shows a block per time of the run (see index.html #loadBlocks): filled when
// in memory, partly filled while loading (by the level requests done or the bytes received), framed when shown.
const frameProgress = new Map(); // key → fraction loaded, for the loads running
let loadBlocksQueued = false, loadBlocksHide = null;

function progressFraction(p) {
  switch (p?.phase) {
    case 'levels': return p.total ? p.done / p.total : 0;
    case 'downloading': return p.total ? 0.1 + (0.8 * p.done) / p.total : 0.3;
    case 'parsing': return 0.95;
    default: return 0.03; // waiting for the server
  }
}

function updateLoadBlocks() {
  if (loadBlocksQueued) return;
  loadBlocksQueued = true;
  requestAnimationFrame(() => {
    loadBlocksQueued = false;
    drawLoadBlocks();
  });
}

// The time line stays in view once there are times to show (and while anything loads)
const timelineWanted = () => framesLoading.size > 0 || (!!state.grid && $('datetime').options.length > 1);
function drawLoadBlocks() {
  const el = $('loadBlocks');
  if (timelineWanted()) {
    clearTimeout(loadBlocksHide);
    loadBlocksHide = null;
    el.classList.add('visible');
  } else if (el.classList.contains('visible') && !loadBlocksHide) {
    loadBlocksHide = setTimeout(() => {
      loadBlocksHide = null;
      if (timelineWanted()) drawLoadBlocks();
      else el.classList.remove('visible');
    }, 1500);
  }
  if (!el.classList.contains('visible')) return;
  const times = [...$('datetime').options].map((o) => o.value);
  let keys;
  try {
    keys = timelineKeys(times);
  } catch {
    return; // the panel settings are not valid (yet)
  }
  const row = el.querySelector('.lb-row');
  while (row.children.length < times.length) {
    const b = document.createElement('div');
    b.append(document.createElement('i'));
    row.append(b);
  }
  while (row.children.length > times.length) row.lastChild.remove();
  let loaded = 0, local = 0;
  times.forEach((t, n) => {
    const b = row.children[n], inMemory = frameCache.has(keys[n]), f = frameProgress.get(keys[n]);
    const stored = !inMemory && f == null && storedKeys.has(keys[n]); // in the local cache: there in a moment
    if (inMemory) loaded++;
    if (stored) local++;
    b.className = `lb${inMemory ? ' done' : f != null ? ' loading' : stored ? ' stored' : ''}${t === state.grid?.datetime ? ' current' : ''}${inAnimationLoop(n) ? '' : ' out'}`;
    b.firstChild.style.width = `${inMemory || stored ? 100 : f != null ? Math.round(f * 100) : 0}%`;
  });
  timelineCounts = `${loaded} of ${times.length} times in memory` +
    (local ? `, ${local} more in the local cache` : '') + (framesLoading.size ? ` · loading ${framesLoading.size}` : '');
  updatePlayhead(true);
}

// The request key of every time, for the current panel settings: only the time differs between them, so they are
// derived from the first one (the bar is redrawn on every shown frame)
let keysCache = { base: '', times: '', keys: [] };
function timelineKeys(times) {
  const base = buildRequest(times[0]).key, joined = times.join();
  if (keysCache.base !== base || keysCache.times !== joined) {
    // The key is a JSON array with the time third (see buildRequest); the run's name can equal its first time
    const parts = JSON.parse(base);
    keysCache = { base, times: joined, keys: times.map((t) => { parts[2] = t; return JSON.stringify(parts); }) };
  }
  return keysCache.keys;
}

// ---- Time line: the playhead on the block bar, and scrubbing by clicking or dragging it
// Position u: 0 … number of times - 1, fractional between two times (block n is centred on n).
const scrub = { dragging: false, pending: null, busy: false, target: null, waiting: false };
let timelineCounts = '', timelineLabel = '', timelineMs = { key: '', ms: [] };

function timelineTimes() {
  const opts = $('datetime').options, key = `${opts.length}:${opts[0]?.value}:${opts[opts.length - 1]?.value}`;
  if (timelineMs.key !== key) timelineMs = { key, ms: [...opts].map((o) => Date.parse(o.value)), iso: [...opts].map((o) => o.value) };
  return timelineMs;
}

// The playhead at the shown moment (the sky's clock while animating, so it moves smoothly)
function updatePlayhead(force = false) {
  const el = $('loadBlocks');
  if (!el.classList.contains('visible') && !force) return;
  const { ms } = timelineTimes(), n = ms.length;
  if (!n || !state.grid) return;
  const t = skyTime();
  let u = 0;
  if (scrub.waiting && scrub.target != null) {
    // The touched moment is still loading: the playhead and label are already there
    const { i, f } = timelineMoment(scrub.target);
    el.querySelector('.lb-head').style.left = `${((i + f + 0.5) / n) * 100}%`;
    const at = ms[i] + (f ? f * (ms[i + 1] - ms[i]) : 0);
    el.querySelector('.lb-label').textContent = timelineLabel = `${toIso(Math.round(at / 60000) * 60000).replace('T', ' ').slice(0, 16)}Z · loading… · ${timelineCounts}`;
    return;
  }
  if (t >= ms[n - 1]) u = n - 1;
  else if (t > ms[0]) {
    let i = 0;
    while (i < n - 2 && ms[i + 1] <= t) i++;
    u = i + (t - ms[i]) / (ms[i + 1] - ms[i]);
  }
  el.querySelector('.lb-head').style.left = `${((u + 0.5) / n) * 100}%`;
  const label = `${toIso(Math.round(t / 60000) * 60000).replace('T', ' ').slice(0, 16)}Z · ${timelineCounts}`;
  if (label !== timelineLabel || force) el.querySelector('.lb-label').textContent = timelineLabel = label;
}

// The moment at position u, following the In between setting (off: the nearest time): { i, f } with
// 0 ≤ f < 1 the fraction towards time i + 1
function timelineMoment(u) {
  const { ms } = timelineTimes(), n = ms.length;
  u = THREE.MathUtils.clamp(u, 0, n - 1);
  const mode = Number($('tweenStep').value);
  let i = Math.min(Math.floor(u), n - 1), f = u - i;
  if (mode === 0 || i === n - 1) {
    i = Math.min(Math.round(u), n - 1);
    f = 0;
  } else if (mode > 0) {
    const span = ms[i + 1] - ms[i], q = mode * 60000;
    f = (Math.round((f * span) / q) * q) / span;
    if (f >= 1) { i++; f = 0; }
  }
  return { i, f: f < 1e-4 ? 0 : f };
}

// Times touched on the time line that are not in memory: loaded most recently touched first, at most as many at
// once as "ahead" in the view bar (loads already running count too), so dragging over many does not start them all
const scrubQueue = [];
function queueScrubLoad(time) {
  const at = scrubQueue.indexOf(time);
  if (at >= 0) scrubQueue.splice(at, 1);
  scrubQueue.unshift(time);
  pumpScrubLoads();
}
function pumpScrubLoads() {
  const limit = Number($('vcPrefetch').value) || 1;
  while (scrubQueue.length && framesLoading.size < limit) {
    const time = scrubQueue.shift();
    let request;
    try { request = buildRequest(time); } catch { continue; }
    if (cachedFrame(request.key) || framesLoading.has(request.key)) continue;
    fetchFrame(request)
      .then(() => { if (scrub.target != null) showTimelineAt(scrub.target); }) // shown if it is still wanted
      .catch((e) => { if (e.name !== 'AbortError') console.warn('Could not load', time, e); })
      .finally(pumpScrubLoads);
  }
}

// Shows the moment at position u: a loaded time, or in between two (blended on the GPU when only the volume is
// shown, interpolated on the CPU otherwise). Times not in memory are queued for loading; meanwhile the nearest
// time in memory is shown, and the moment itself when it arrives (if the time line is still there).
function showTimelineAt(u) {
  const { ms, iso } = timelineTimes();
  if (!ms.length) return;
  scrub.target = u;
  const { i, f } = timelineMoment(u);
  const get = (k) => {
    try { return cachedFrame(buildRequest(iso[k]).key) || null; } catch { return null; }
  };
  const a = get(i), b = f > 0 ? get(i + 1) : null;
  if (!a) queueScrubLoad(iso[i]);
  if (f > 0 && !b) queueScrubLoad(iso[i + 1]);
  scrub.waiting = !a || (f > 0 && !b);
  if (scrub.waiting) {
    // Meanwhile the nearest time that is in memory, if any
    const near = f < 0.5 ? (a ? [a, i] : b ? [b, i + 1] : null) : (b ? [b, i + 1] : a ? [a, i] : null);
    if (near && state.grid !== near[0]) {
      $('datetime').value = iso[near[1]];
      showGrid(near[0]);
    }
    setStatus(`Loading ${iso[!a ? i : i + 1]}…`);
    updatePlayhead(true);
    return;
  }
  scrub.target = null;
  $('datetime').value = iso[i];
  if (b && sameShape(a, b)) {
    const time = toIso(Math.round((ms[i] + f * (ms[i + 1] - ms[i])) / 60000) * 60000);
    if (state.grid !== a && canBlendOnGpu()) showGrid(a);
    if (state.grid === a && canBlendOnGpu() && (state.volume?.nextGrid === b || prepareVolumeBlend(b))) setVolumeBlend(f, time);
    else showGrid(interpolateGrid(a, b, f, time));
  } else if (state.grid !== a) {
    showGrid(a);
  } else if (gpuTween) {
    resetVolumeBlend();
    requestRender();
  }
  updateSun({ hud: !f }); // the HUD keeps the loaded time
  setStatus(`Time ${shownTimeOf(state.grid) || iso[i]}${f ? ' (in between)' : ''}`);
  updatePlayhead(true);
}

// Several pointer moves can come in one frame: only the newest position is shown, once per frame
function scrubTo(u) {
  scrub.pending = u;
  if (scrub.busy) return;
  scrub.busy = true;
  requestAnimationFrame(() => {
    scrub.busy = false;
    const next = scrub.pending;
    scrub.pending = null;
    if (next != null) showTimelineAt(next);
  });
}

{
  // Only the blocks scrub: the animation controls share the bar
  const bar = $('loadBlocks'), track = bar.querySelector('.lb-track');
  const positionOf = (e) => {
    const r = bar.querySelector('.lb-row').getBoundingClientRect(), n = timelineTimes().ms.length;
    return ((e.clientX - r.left) / r.width) * n - 0.5;
  };
  track.addEventListener('pointerdown', (e) => {
    if (!bar.classList.contains('visible') || !state.grid) return;
    stopAnimation(); // scrubbing pauses; the loop is kept
    scrub.dragging = true;
    try { track.setPointerCapture(e.pointerId); } catch { /* e.g. a synthetic event: no capture */ }
    scrubTo(positionOf(e));
    e.preventDefault();
  });
  track.addEventListener('pointermove', (e) => { if (scrub.dragging) scrubTo(positionOf(e)); });
  const end = () => { scrub.dragging = false; };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
}

// The view controls collapse to a small button (remembered in this browser)
function setViewControlsCollapsed(collapsed) {
  $('viewControls').classList.toggle('collapsed', collapsed);
  $('vcCollapse').hidden = collapsed;
  $('vcExpand').hidden = !collapsed;
  try { localStorage.setItem('viewControlsCollapsed', collapsed ? '1' : '0'); } catch { /* not remembered */ }
}
// The view bar is a grid across the view: as many columns as fit (VC_CELL px each at least), and when that takes
// more than one row, as few columns as fill those rows evenly (11 items where 9 fit: 6 and 5, not 9 and 2)
const VC_CELL = 265, VC_GAP = 18; // a cell as wide as the time needs: its name, ‹ ›, and the date and time in full
function layoutViewBar() {
  const box = document.querySelector('.vc-items');
  const items = [...box.children].filter((el) => el.tagName === 'LABEL' && !el.hidden).length;
  if (!items || !box.clientWidth) return;
  const fit = Math.max(1, Math.min(items, Math.floor((box.clientWidth + VC_GAP) / (VC_CELL + VC_GAP))));
  box.style.setProperty('--vc-cols', Math.ceil(items / Math.ceil(items / fit)));
}
new ResizeObserver(layoutViewBar).observe(document.querySelector('.vc-items'));
new MutationObserver(layoutViewBar).observe(document.querySelector('.vc-items'), { attributes: true, attributeFilter: ['hidden'], subtree: true });
$('vcCollapse').addEventListener('click', () => setViewControlsCollapsed(true));
$('vcExpand').addEventListener('click', () => setViewControlsCollapsed(false));
try { if (localStorage.getItem('viewControlsCollapsed') === '1') setViewControlsCollapsed(true); } catch { /* default: shown */ }

// The grid for a request: from the cache, from a load already running, or loaded now
function fetchFrame({ opts, meta, key }, { signal, onProgress, onUrl } = {}) {
  const grid = cachedFrame(key);
  if (grid) return Promise.resolve(Object.assign(grid, meta)); // the vertical coordinate switch can have changed it
  if (framesLoading.has(key)) return framesLoading.get(key);
  frameProgress.set(key, 0);
  const progress = (p) => {
    frameProgress.set(key, progressFraction(p));
    updateLoadBlocks();
    onProgress?.(p);
  };
  const promise = loadCubeOffThread(opts, { signal, onProgress: progress, onUrl, key })
    .then((grid) => {
      Object.assign(grid, meta);
      ensureCloud(grid); // before it is counted in the memory used
      cacheFrame(key, grid);
      return grid;
    })
    .finally(() => {
      if (framesLoading.get(key) === promise) {
        framesLoading.delete(key);
        frameProgress.delete(key);
      }
      updateLoadBlocks();
      updateLocalCacheInfo(1000); // after the worker has written it
    });
  framesLoading.set(key, promise);
  updateLoadBlocks();
  return promise;
}

// The cloud fraction of a grid with the derived clouds, for the critical relative humidity of the view bar: computed
// from its relative humidity when it has none yet or one for another value. A new array, so the range and the
// isosurfaces are computed again.
const cloudRhCritical = () => Number($('vcCloudRh').value);
function ensureCloud(g) {
  const rh = g?.cloud && g.data[CLOUD_RH_PARAM];
  if (!rh || (g.cloudRh === cloudRhCritical() && g.data[CLOUD_PARAM])) return g;
  g.data[CLOUD_PARAM] = cloudFromHumidity(rh, cloudRhCritical());
  g.cloudRh = cloudRhCritical();
  delete g.uid; // a new field for the isosurface worker
  delete g.rangeOf; // and its own range
  return g;
}

function showGrid(grid) {
  ensureCloud(grid);
  requestRender();
  queueMicrotask(() => updateSun({ hud: !grid.shownTime })); // the sun follows the shown time; the HUD the loaded one
  // Keep the camera when only the time or parameter changed, and in the same place on the Earth (walking, flying or
  // orbiting) when only the resolution changed (a horizontal or vertical step: the scene's origin moves a little);
  // fit it again for a new area
  const old = state.grid, oldGeo = state.geo, oldGlobe = globe;
  const refit = !old || !sameArea(old, grid);
  const moved = !refit && viewKey(old) !== viewKey(grid);
  const keep = moved ? scenePlaces(oldGeo, oldGlobe) : null;
  state.grid = grid;
  rebuildAll();
  if (refit) fitCamera();
  else if (keep) keep();
  updateLoadBlocks(); // the frame around the shown time
}

// Height per level (Vertical coordinate): the heights of the model levels of this collection, from the pressure,
// temperature and dew point in one column of the model, at the centre of the area and the time in the panel: one position query of a few kB,
// once per collection (every time and area after it uses the same heights, so the scene keeps its shape). When it
// cannot be had the levels stay evenly spaced, and levelHeightsNote says why.
let levelHeightsNote = '';
async function ensureLevelHeights(signal) {
  levelHeightsNote = '';
  const url = state.collectionUrl, vertical = state.vertical;
  if ($('vmode').value !== 'heights' || vertical?.kind !== 'level' || !vertical.values.length || levelHeights.has(url)) return;
  const param = pressureParamOf(state.collection);
  try {
    if (!state.collection?.parameter_names?.[param]) throw new Error(`this collection has no ${param}`);
    const [w, s, e, n] = readBBox();
    // With the temperature and the dew point of the column, when the collection has them: the heights then follow
    // from the model's own air, not from the standard atmosphere (see columnHeightsKm)
    const air = cloudPairOf(state.collection);
    const column = await loadLevelColumn({
      collectionUrl: url, instance: $('instance').value, datetime: $('datetime').value, levels: vertical.values,
      params: [param, ...(air ? [air.t, air.td] : [])],
      lon: +((w + e) / 2).toFixed(3), lat: +((s + n) / 2).toFixed(3),
    }, { signal });
    if (!column[param].size) throw new Error(`no ${param} at the centre of the area`);
    // Above the surface there: the lowest level of the collection (a few metres above the ground) is at 0 m
    levelHeights.set(url, columnHeightsKm({ pressure: column[param], temperature: air && column[air.t], dewPoint: air && column[air.td] }).km);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    console.warn(e);
    levelHeightsNote = `. Levels evenly spaced: their heights could not be loaded (${e.message})`;
  }
}

// Shows the time of the panel settings: from memory, the local cache or the server (Data → Local cache → Clear
// empties the local cache, so the times are loaded from the server again)
// retry: what Try again does when the load fails (default: this load again)
async function loadData({ retry = () => loadData() } = {}) {
  hideError();
  stopAnimation();
  scrub.target = null; // a time chosen in the panel replaces one touched on the time line
  scrub.waiting = false;
  await state.timesReady;
  state.abort?.abort();
  const ac = new AbortController();
  state.abort = ac;
  try { await ensureLevelHeights(ac.signal); } catch { /* another load took over */ }
  if (state.abort !== ac) return;
  let request;
  try {
    request = buildRequest();
  } catch (e) {
    setStatus(e.message, true);
    return;
  }
  const { opts } = request;
  const cached = cachedFrame(request.key);
  if (cached) {
    showGrid(Object.assign(cached, request.meta));
    setStatus(`Shown from memory: ${cached.nx}×${cached.ny}×${cached.nz} points at ${opts.datetime}${levelHeightsNote}`);
    if (state.abort === ac) state.abort = null;
    return true;
  }

  $('load').disabled = true;
  $('cancel').disabled = false;
  setStatus(`Requesting levels ${opts.levelFrom}–${opts.levelTo}, at most ${opts.levelsPerRequest} per request…`);
  const loader = startLoader();
  const t0 = performance.now();
  try {
    const grid = await fetchFrame(request, {
      signal: ac.signal,
      onUrl: (u) => { $('requestUrl').href = u; $('requestUrl').textContent = u; },
      onProgress: loader.update,
    });
    loader.update({ phase: 'building' });
    await new Promise((res) => requestAnimationFrame(() => setTimeout(res)));
    if (state.abort !== ac) return; // another load or the animation took over
    showGrid(grid);
    const s = ((performance.now() - t0) / 1000).toFixed(grid.fromStore ? 2 : 1);
    const step = grid.stride > 1 ? ` (${grid.sourceSize.join('×')} averaged ${grid.stride}×${grid.stride})`
      : grid.serverReduced ? ' (fewer cells, chosen by the server)' : '';
    setStatus(`Loaded ${grid.nx}×${grid.ny}×${grid.nz} points${grid.proj ? ' on the native grid' : ''}${step}${grid.fromStore ? ' from the local cache' : ` with ${grid.requests} request${grid.requests > 1 ? 's' : ''}`} in ${s} s${levelHeightsNote}`);
    return true;
  } catch (e) {
    if (e.name === 'AbortError') setStatus('Cancelled');
    else {
      console.error(e);
      setStatus(e.message, true, { retry });
    }
  } finally {
    loader.stop();
    $('load').disabled = false;
    $('cancel').disabled = true;
    if (state.abort === ac) state.abort = null;
  }
}

// ---------------------------------------------------------------- animation over time
// Steps through the times of the instance, wrapping around. The next time is loaded while the current one is
// shown, and every loaded time stays in the frame cache, so the second loop plays from memory.

const anim = { playing: false, abort: null, loop: null }; // loop: { instance, start, n } (indices into the times)

// The animation loop (Loop length in the view bar): n times from start. A new loop starts at the shown time,
// shifted back so it has its full length when the run ends sooner; playing again within the loop keeps it.
const loopSetting = (count) => ($('vcSteps').value === 'all' ? count : Math.min(Number($('vcSteps').value), count));
function animationLoop(times, index) {
  const n = loopSetting(times.length), l = anim.loop;
  const same = l && l.instance === $('instance').value && l.count === times.length;
  if (same && index >= l.start && index < l.start + l.n) return l; // a changed length applies from the same start
  anim.loop = { instance: $('instance').value, count: times.length, start: Math.max(0, Math.min(index, times.length - n)), n };
  return anim.loop;
}
const inAnimationLoop = (i) => {
  const l = anim.loop;
  if (!l || l.instance !== $('instance').value || l.count !== $('datetime').options.length) return true;
  return i >= l.start && i < l.start + l.n;
};

// While animating, the sun, moon and stars do not jump from one time to the next: the sky's time runs smoothly
// from the shown time to the next one during the frame interval, and waits there if the next one is still loading
const skyClock = { from: null, to: null, start: 0, duration: 1, shown: null };
// The time an in-between frame shows: its own (interpolated on the CPU), or the volume's blend (on the GPU)
let gpuTween = null; // { grid, time }: the volume of grid is blended towards the next time
const shownTimeOf = (g) => g?.shownTime || (gpuTween && gpuTween.grid === g ? gpuTween.time : null);

function skyTime() {
  const shown = shownTimeOf(state.grid) || state.grid?.datetime; // an in-between frame has its own time
  const fallback = shown ? Date.parse(shown) : Date.now();
  if (!anim.playing || skyClock.from == null) return fallback;
  const f = THREE.MathUtils.clamp((appNow() - skyClock.start) / skyClock.duration, 0, 1);
  return skyClock.from + (skyClock.to - skyClock.from) * f;
}
function startSkyClock(time, nextTime, start = appNow()) {
  const from = Date.parse(time), to = Date.parse(nextTime);
  Object.assign(skyClock, { from, to: to > from ? to : from, start, duration: Math.max(Number($('vcSpeed').value), 50) });
}
const holdSkyClock = (time) => startSkyClock(time, time); // stays at this time until the next step starts

// In between two loaded times (Appearance → In between): every value interpolated linearly, directions along the
// shorter way round. Only for the same grid and parameters; it is shown, not cached.
const sameShape = (a, b) => a && b && a.nx === b.nx && a.ny === b.ny && a.nz === b.nz && a.param === b.param &&
  Object.keys(a.data).every((p) => b.data[p]?.length === a.data[p].length);

// The in-between frames write into two sets of arrays in turn (the one shown and the next), so they do not leave
// megabytes of garbage behind every frame
const tweenBuffers = [{}, {}];
let tweenTurn = 0;
function interpolateGrid(a, b, f, time) {
  ensureCloud(a);
  ensureCloud(b);
  const data = {}, buffers = tweenBuffers[(tweenTurn ^= 1)];
  for (const [p, B] of Object.entries(b.data)) {
    const A = a.data[p];
    const out = buffers[p]?.length === B.length ? buffers[p] : (buffers[p] = new Float32Array(B.length));
    if (p === b.wind?.dir || p === b.advect?.dir) {
      for (let n = 0; n < B.length; n++) {
        const d = ((B[n] - A[n] + 540) % 360) - 180;
        const v = (A[n] + f * d + 360) % 360;
        out[n] = v === v ? v : f < 0.5 ? A[n] : B[n];
      }
    } else {
      for (let n = 0; n < B.length; n++) {
        const v = A[n] + (B[n] - A[n]) * f;
        out[n] = v === v ? v : f < 0.5 ? A[n] : B[n]; // where only one has data: the nearer one
      }
    }
    data[p] = out;
  }
  const g = { ...a, data, shownTime: time };
  delete g.uid; // a new field for the isosurface worker
  delete g.rangeOf; // and its own range
  return g;
}
// Called every frame: moves the sky on when its time changed; true while it is moving
function advanceSkyClock(now) {
  if (!anim.playing || skyClock.from == null || skyClock.to === skyClock.from) return false;
  if (!(sunGroup.visible || celestialGroup.visible)) return false;
  const t = skyTime();
  if (t === skyClock.shown) return false;
  updateSun({ hud: false }); // the HUD stays calm: it follows the loaded times, the time line the moment
  return true;
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function updatePlayButton() {
  $('vcPlay').textContent = anim.playing ? '\u23F8\uFE0E' : '\u25B6\uFE0E'; // text, not emoji, symbols
  $('vcPlay').title = anim.playing ? 'Pause the animation' : 'Animate over time';
  $('vcPlay').classList.toggle('active', anim.playing);
  $('vcStop').disabled = !anim.playing && $('vcTime').value === firstTime(); // already at the start
  $('vcNow').disabled = !anim.playing && $('vcTime').value === nowTime(); // already there
  updateStepButtons();
  updateLoadBlocks();
}

function stopAnimation() {
  if (!anim.playing) return;
  anim.playing = false;
  anim.abort?.abort();
  anim.abort = null;
  skyClock.from = null;
  updateSun(); // back to the shown time
  updatePlayButton();
  $('vcAnimInfo').textContent = '';
  setStatus('Animation paused');
}

async function startAnimation() {
  const times = [...$('datetime').options].map((o) => o.value);
  if (times.length < 2) {
    setStatus('Only one time: nothing to animate', true);
    return;
  }
  hideError();
  state.abort?.abort(); // a load from the panel is replaced by the animation
  // Times touched on the time line wait: the animation's own loading goes first (loads running finish)
  scrubQueue.length = 0;
  scrub.target = null;
  scrub.waiting = false;
  anim.playing = true;
  // This run of the animation: it ends when the animation stops, and also when another run has started meanwhile
  // (paused and played again before this one noticed, e.g. within a slow frame): otherwise both would go on, each
  // showing its own times in turn
  const run = (anim.run = (anim.run ?? 0) + 1);
  const live = () => anim.playing && anim.run === run;
  anim.abort = new AbortController();
  const { signal } = anim.abort;
  updatePlayButton();
  let index = Math.max(0, times.indexOf(state.grid?.datetime ?? $('datetime').value));
  const loop = animationLoop(times, index);
  // The time after i within the loop (k steps on), wrapping to its start; the loop length can change while playing
  const after = (i, k = 1) => {
    loop.n = Math.max(2, Math.min(loopSetting(times.length), times.length - loop.start));
    return loop.start + ((((i - loop.start + k) % loop.n) + loop.n) % loop.n);
  };
  let current = state.grid; // the grid shown for times[index]
  let shownAt = appNow();
  anim.loading = false;
  holdSkyClock(times[index]);
  requestRender();
  try {
    while (live()) {
      const next = after(index);
      const request = buildRequest(times[next]);
      const ready = !!cachedFrame(request.key); // loading shows in the block bar in the view
      anim.loading = !ready; // a movie being recorded waits for it (see recordMovie)
      const grid = await fetchFrame(request, { signal });
      if (!live()) break;
      anim.loading = false;
      // Load the next times while this one is shown (Prefetch in the view bar)
      const ahead = Number($('vcPrefetch').value) || 1;
      for (let a = 1; a <= Math.min(ahead, loop.n - 1); a++) {
        fetchFrame(buildRequest(times[after(next, a)]), { signal }).catch(() => {});
      }
      if (!live()) break;
      // The step to the next time starts when that one is there: from when this one was shown if it was in
      // memory already, otherwise now (the sky and the data waited at this time meanwhile)
      const stepStart = ready ? shownAt : appNow();
      const speed = Number($('vcSpeed').value);
      startSkyClock(times[index], times[next], stepStart);
      const t0 = Date.parse(times[index]), t1 = Date.parse(times[next]);
      const mode = Number($('tweenStep').value); // minutes between in-between frames, -1: continuous, 0: off
      const continuous = mode < 0, tween = continuous ? 0 : mode * 60000;
      const tweening = mode !== 0 && t1 - t0 > tween && sameShape(current, grid);
      if (tweening && canBlendOnGpu() && prepareVolumeBlend(grid)) {
        // On the GPU: only the blend between this time and the next changes, following the sky's clock
        let shown = -1;
        while (live() && appNow() - stepStart < speed) {
          const f = THREE.MathUtils.clamp((skyTime() - t0) / (t1 - t0), 0, 1);
          const fq = continuous ? f : (Math.floor((f * (t1 - t0)) / tween) * tween) / (t1 - t0);
          if (fq !== shown && fq < 1) {
            shown = fq;
            const time = toIso(Math.round((t0 + fq * (t1 - t0)) / 60000) * 60000); // shown to the minute
            setVolumeBlend(fq, time); // the time line shows the moment; the HUD keeps the loaded time
          }
          await nextFrame();
        }
      } else if (tweening) {
        // On the CPU: in between frames at whole multiples of the interval. Continuous with isosurfaces: the next
        // as soon as the isosurface worker has finished the one before (as smooth as it can compute); otherwise
        // every 5 minutes.
        // (only with the worker: small grids are computed here, where every frame would wait for it)
        const surfaces = () => isoGroup.visible && state.isos.some((i) => i.visible) && !!isoWorker && !isoWorkerFailed &&
          grid.nx * grid.ny * grid.nz >= WORKER_MIN_POINTS;
        const step = tween || (surfaces() ? 0 : 5 * 60000);
        let shown = t0;
        while (live() && appNow() - stepStart < speed) {
          const now = skyTime();
          const t = step ? t0 + Math.floor((now - t0) / step) * step : Math.round(now / 60000) * 60000;
          const busy = surfaces() && state.isos.some((i) => i.visible && i.busy);
          if (t > shown && t < t1 && !busy) {
            shown = t;
            showGrid(interpolateGrid(current, grid, (t - t0) / (t1 - t0), toIso(t)));
          }
          await nextFrame();
        }
      } else {
        // In steps of at most 50 ms, so a movie that starts meanwhile takes over the clock
        while (live() && appNow() - stepStart < speed) {
          await (movie.active ? nextFrame() : sleep(Math.min(50, speed - (appNow() - stepStart))));
        }
      }
      if (!live()) break;
      $('datetime').value = times[next];
      shownAt = appNow();
      holdSkyClock(times[next]);
      showGrid(grid);
      $('vcAnimInfo').textContent = `${next - loop.start + 1}/${loop.n}`;
      setStatus(`Animating: ${times[next]} (${next - loop.start + 1} of ${loop.n}${loop.n < times.length ? `, times ${loop.start + 1}–${loop.start + loop.n} of ${times.length}` : ''}), ${frameCache.size} times in memory (${fmtBytes(frameCacheBytes)})`);
      index = next;
      current = grid;
      await nextFrame(); // let the frame be drawn
    }
  } catch (e) {
    if (e.name !== 'AbortError' && live()) {
      console.error(e);
      stopAnimation();
      setStatus(e.message, true);
    }
  }
}

// 1234 → 1234, 45678 → 45.7 k, 1234567 → 1.23 M
const fmtCount = (n) => (n >= 1e6 ? `${(n / 1e6).toPrecision(3)} M` : n >= 1e4 ? `${(n / 1e3).toPrecision(3)} k` : `${n ?? 0}`);

const fmtBytes = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);

// Overlay in the 3D view plus the panel progress bar; update() takes loadCube progress events.
function startLoader(first = { phase: 'waiting' }) {
  const t0 = performance.now();
  let p = first;
  const render = () => {
    const sec = `${((performance.now() - t0) / 1000).toFixed(1)} s`;
    let title, detail = sec, frac = null;
    switch (p.phase) {
      case 'metadata':
        title = 'Opening collection…';
        break;
      case 'waiting':
        title = 'Waiting for server…';
        detail = `${sec} · an uncached multi-level cube can take 30–40 s`;
        break;
      case 'downloading':
        title = 'Downloading cube';
        frac = p.total ? p.done / p.total : null;
        detail = `${fmtBytes(p.done)}${p.total ? ` / ${fmtBytes(p.total)}` : ''} · ${sec}`;
        break;
      case 'levels':
        title = `Loading levels ${p.done} / ${p.total}`;
        frac = p.total ? p.done / p.total : null;
        detail = `request ${p.requestsDone} / ${p.requests} done · ${sec}`;
        break;
      case 'parsing':
        title = 'Decoding CoverageJSON…';
        break;
      default:
        title = 'Building 3D scene…';
    }
    $('loadTitle').textContent = title;
    $('loadDetail').textContent = detail;
    $('cancel2').hidden = p.phase === 'metadata'; // reading the metadata cannot be cancelled
    $('loadBar').parentElement.classList.toggle('indeterminate', frac === null);
    $('loadBar').style.width = frac === null ? '' : `${(frac * 100).toFixed(1)}%`;
    if (frac === null) $('progress').removeAttribute('value');
    else $('progress').value = frac;
  };
  $('overlay').hidden = false;
  render();
  const timer = setInterval(render, 100);
  return {
    update: (next) => { p = next; render(); },
    stop: () => {
      clearInterval(timer);
      $('overlay').hidden = true;
      $('progress').value = 0;
    },
  };
}

async function applyUrl() {
  hideError();
  try {
    const p = parseCubeUrl($('url').value);
    $('collectionUrl').value = p.collectionUrl;
    if (p.bbox?.length === 4) ['bboxW', 'bboxS', 'bboxE', 'bboxN'].forEach((id, n) => ($(id).value = p.bbox[n]));
    if (p.levels) {
      $('levelFrom').value = p.levels[0];
      $('levelTo').value = p.levels[1];
    }
    await loadCollection(p.collectionUrl, p);
    // A native cube URL has its bbox in rotated coordinates; the panel shows lon/lat
    if (p.bbox?.length === 4 && p.crs && state.native?.crs === p.crs) setBBox(bboxToGeo(state.native.proj, p.bbox));
    await loadData();
  } catch (e) {
    console.error(e);
    setStatus(e.message, true, { retry: applyUrl });
  }
}

// ---------------------------------------------------------------- geometry

// The scene positions only change with the grid, levels and vertical coordinate: a new time of the same grid (an
// animation step or an in-between frame) keeps them, unless the heights come from the data (pressure altitude)
let geoKey = null;
function computeGeo() {
  const g = state.grid;
  const { nx, ny, nz, lons, lats } = g;
  const fromData = g.vmode === 'pressure' && !!g.data[g.pressureParam];
  const perLevel = g.vmode === 'heights' && g.levelKm; // model levels at one height each
  const key = fromData ? null : [viewKey(g), nz, g.vkind, g.levels.join(','), perLevel ? perLevel.join(',') : '', g.proj?.proj4 ?? ''].join('|');
  if (key && key === geoKey && state.geo) return;
  geoKey = key;
  const lon0 = (lons[0] + lons[nx - 1]) / 2, lat0 = (lats[0] + lats[ny - 1]) / 2;
  // km per unit of the grid's x and y at its centre: per degree, or per km of a native grid in lengths (whose scale
  // is only true at its standard parallel)
  const [kx, ky] = g.proj ? g.proj.kmPerUnit(lon0, lat0) : [111.32 * Math.cos((lat0 * Math.PI) / 180), 110.57];
  const px = Float32Array.from(lons, (l) => (l - lon0) * kx);
  const py = Float32Array.from(lats, (l) => (l - lat0) * ky);
  const ext = Math.max(px[nx - 1] - px[0], py[ny - 1] - py[0]);
  const pz = new Float32Array(nx * ny * nz);
  let levelSpacing = 0;
  if (g.vkind === 'pressure' || g.vkind === 'height' || perLevel) {
    // Pressure levels at their ISA height, heights above ground at their height, model levels at the height loaded
    // for them
    for (let k = 0; k < nz; k++) {
      const km = perLevel ? perLevel[k] : g.vkind === 'pressure' ? isaAltitudeKm(g.levels[k]) : g.levels[k] * (g.vkm ?? 0.001);
      pz.fill(km * KM_SCALE, k * nx * ny, (k + 1) * nx * ny);
    }
  } else if (g.vmode === 'pressure' && g.data[g.pressureParam]) {
    const p = g.data[g.pressureParam];
    for (let n = 0; n < pz.length; n++) pz[n] = p[n] > 0 ? isaAltitudeKm(p[n]) * KM_SCALE : NaN;
    // Fill missing pressures with the level mean so geometry stays intact.
    const layer = nx * ny;
    for (let k = 0; k < nz; k++) {
      let sum = 0, cnt = 0;
      for (let n = k * layer; n < (k + 1) * layer; n++) if (pz[n] === pz[n]) { sum += pz[n]; cnt++; }
      for (let n = k * layer; n < (k + 1) * layer; n++) if (pz[n] !== pz[n]) pz[n] = cnt ? sum / cnt : 0;
    }
  } else {
    // Box height ~0.6× the width for small areas, capped so large domains stay flat.
    levelSpacing = (0.6 * Math.min(ext, 500)) / Math.max(nz - 1, 1);
    for (let k = 0; k < nz; k++) pz.fill((nz - 1 - k) * levelSpacing, k * nx * ny, (k + 1) * nx * ny);
  }
  let zmin = Infinity, zmax = -Infinity;
  for (const z of pz) { if (z < zmin) zmin = z; if (z > zmax) zmax = z; }
  state.geo = { px, py, pz, lon0, lat0, kx, ky, ext, zmin, zmax, levelSpacing, frame: sceneFrame(g, lon0, lat0, kx, ky) };
}

// The scene's axes as Earth-fixed unit vectors, at the centre of the data: x and y along the grid (east and
// north on a lon/lat grid; on a rotated pole grid turned to grid north), z up. Directions such as the sun's
// are turned into the scene with it.
function sceneFrame(g, lon0, lat0, kx, ky) {
  const [lon, lat] = g.proj ? g.proj.toGeo(lon0, lat0) : [lon0, lat0];
  let alpha = 0; // angle of true north from the scene's +y, clockwise
  if (g.proj) {
    const [x2, y2] = g.proj.toRot(lon, Math.min(89.9, lat + 0.05));
    alpha = Math.atan2((x2 - lon0) * kx, (y2 - lat0) * ky);
  }
  const { east, north, up } = enuFrame(lon, lat);
  const ca = Math.cos(alpha), sa = Math.sin(alpha);
  const x = east.map((e, i) => ca * e + sa * north[i]);
  const y = east.map((e, i) => -sa * e + ca * north[i]);
  return { lon, lat, x, y, up };
}

// Sun at the shown time: its direction in the scene (towards the sun), the light, the sky's daylight and the disc
function updateSun({ hud = true } = {}) {
  const time = skyTime();
  skyClock.shown = time;
  updateStars(time);
  const on = $('sunOn').checked && state.grid && state.geo;
  sunGroup.visible = !!on;
  if (!on) {
    moonState.dir = null;
    sunState.dir = null;
    sun.position.copy(DEFAULT_LIGHT);
    sun.intensity = 1.8;
    hemiLight.intensity = 1.4;
    volumeUniforms.lightDir.value.set(-0.4, -0.6, 1.0).normalize();
    skyDomeMaterial.uniforms.daylight.value = 0;
    skyDomeMaterial.uniforms.sunDir.value.set(0, 0, -1);
    starUniforms.fade.value = 1;
    globeEarthUniforms.sunOn.value = 0;
    requestRender();
    updateHud();
    return;
  }
  const { frame } = state.geo;
  const s = sunPosition(time).ecef;
  const dir = new THREE.Vector3(dot(frame.x, s), dot(frame.y, s), dot(frame.up, s)).normalize();
  sunState.dir = dir;
  sunState.elevation = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(dir.z, -1, 1)));
  const enu = enuFrame(frame.lon, frame.lat); // azimuth from true north, also on a rotated grid
  sunState.azimuth = (THREE.MathUtils.radToDeg(Math.atan2(dot(enu.east, s), dot(enu.north, s))) + 360) % 360;
  // Daylight from just below the horizon (twilight) to well above it
  const daylight = THREE.MathUtils.smoothstep(dir.z, -0.1, 0.25);
  sun.position.copy(dir);
  sun.intensity = 0.25 + 1.9 * THREE.MathUtils.smoothstep(dir.z, -0.05, 0.3);
  hemiLight.intensity = 0.7 + 0.7 * daylight;
  volumeUniforms.lightDir.value.copy(dir.z > -0.1 ? dir : DEFAULT_LIGHT).normalize();
  skyDomeMaterial.uniforms.daylight.value = daylight;
  skyDomeMaterial.uniforms.sunDir.value.copy(dir);
  starUniforms.fade.value = 1 - daylight;
  globeEarthUniforms.sunDir.value.copy(dir);
  globeEarthUniforms.sunOn.value = 1;
  const disc = sunGroup.children[0];
  disc.position.copy(dir).multiplyScalar(0.97);
  disc.scale.setScalar(0.11);
  disc.visible = true; // hidden below the horizon by updateSkyObjects
  // The moon, lit from the sun's direction
  const m = moonPosition(time);
  const moonDir = new THREE.Vector3(dot(frame.x, m.ecef), dot(frame.y, m.ecef), dot(frame.up, m.ecef)).normalize();
  moonState.dir = moonDir;
  moonState.elevation = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(moonDir.z, -1, 1)));
  moonState.illuminated = m.illuminated;
  moon.position.copy(moonDir).multiplyScalar(0.95);
  moonMaterial.uniforms.sunDir.value.copy(dir);
  realLight.key = ''; // the realistic light follows, with the next frame
  requestRender();
  if (hud) updateHud();
}

// Realistic light (Appearance → Realistic light, with the sun): everything in the light there really is at the
// shown time, as from where the camera is. The sky gets its twilight colours (see the sky's shader), the clouds the
// light of the sun and the sky at their height (cloudLight in volume.js; only the derived clouds: other data keeps
// its colours), the ground, the borders and the haze get dark and take the colour of the light, the stars come out
// when it is dark enough, and the lights on the KNMI and the isosurfaces follow the sun: warm and weak when it is
// low, gone when it is down, with a little moonlight at night.
// The sky and the clouds have a second version of their shader for it (the define REAL_LIGHT), so with the option
// off they are the shaders they were, and nothing here is done; the rest goes through colours and lights that were
// there already.
const realLight = { on: false, key: '', up: new THREE.Vector3(), haze: new THREE.Color(), sun: new THREE.Color(1, 1, 1) };
const REAL_HAZE = { night: new THREE.Color(0x14181f), dusk: new THREE.Color(0x767d92), warm: new THREE.Color(0xd8b99c) };
const HEMI_SKY = new THREE.Color(0xdde8ff), HEMI_DUSK = new THREE.Color(0x8fa5e0);
function setDefine(mat, name, on) {
  if (!mat || (name in mat.defines) === on) return;
  if (on) mat.defines[name] = ''; else delete mat.defines[name];
  mat.needsUpdate = true;
}
// The ground's own colours again, times the light on them
function lightGround() {
  for (const group of [groundGroup, earthGroup, mapGroup]) {
    for (const o of group.children) {
      const mat = o.material;
      if (!mat?.color || mat.colorWrite === false) continue;
      mat.userData.own ??= mat.color.clone(); // lines: their colour as made
      mat.color.copy(mat.userData.own).multiply(groundLight);
    }
  }
  knmiTower.userData.rose.material.color.copy(groundLight);
}
function lightGroundLines(light) {
  if (groundLines.on.value > 0) groundLines.on.value = light;
  groundLines.light = light;
}
// Every frame that is drawn
function updateRealLight() {
  const on = $('realLightOn').checked && !!sunState.dir;
  if (!on && !realLight.on) return;
  const clouds = (param) => on && param === CLOUD_PARAM;
  setDefine(skyDomeMaterial, 'REAL_LIGHT', on);
  setDefine(volumeMaterial, 'REAL_LIGHT', clouds(state.grid?.param));
  for (const layer of state.layers) setDefine(layer.material, 'REAL_LIGHT', clouds(layer.param));
  if (!on) {
    realLight.on = false;
    realLight.key = '';
    groundLight.setRGB(1, 1, 1);
    lightGround();
    lightGroundLines(1);
    globeEarthUniforms.night.value = 0.25;
    sun.color.setRGB(1, 1, 1);
    hemiLight.color.copy(HEMI_SKY);
    fill.intensity = 0.5;
    updateSun({ hud: false }); // the lights and the stars as they are without it
    return;
  }
  realLight.on = true;
  const { smoothstep, lerp } = THREE.MathUtils;
  const up = upAt(camera.position, realLight.up);
  const s = sunState.dir.dot(up); // sine of the sun's elevation where the camera is
  // Moonlight: up to 3.5 times the light of a night without the moon, with a full moon high up
  const night = 1 + 2.5 * (moonState.dir ? moonState.illuminated * Math.max(moonState.dir.dot(up), 0) : 0);
  const key = `${s.toFixed(4)} ${night.toFixed(2)} ${globe ? 1 : 0} ${state.geo?.zmin} ${state.geo?.zmax}`;
  if (key === realLight.key) {
    lightGround(); // a handful of materials: those made since (another map, the earth around it) come along
    return;
  }
  realLight.key = key;
  const fromNight = smoothstep(s, -0.3, -0.05), toDay = smoothstep(s, -0.05, 0.28);
  const warm = smoothstep(s, -0.05, 0.02) * (1 - smoothstep(s, 0.05, 0.35)); // around sunrise and sunset
  const cool = 1 - smoothstep(s, -0.12, 0); // after it: what light there is comes from the blue sky
  // The clouds
  const u = volumeUniforms;
  u.sunScene.value.copy(sunState.dir);
  u.lightKm.value.set((state.geo?.zmin ?? 0) / KM_SCALE, ((state.geo?.zmax ?? 0) - (state.geo?.zmin ?? 0)) / KM_SCALE);
  u.nightLight.value = night;
  // The sun's own colour: what is left of its light, as a colour
  const [r, g, b] = sunTint(Math.max(s, 0));
  realLight.sun.setRGB(1, 0.3 + (0.7 * g) / r, 0.12 + (0.88 * b) / r);
  // The lights on the KNMI and the isosurfaces
  sun.color.copy(realLight.sun);
  sun.intensity = 2 * smoothstep(s, -0.03, 0.25);
  hemiLight.color.copy(HEMI_DUSK).lerp(HEMI_SKY, toDay);
  hemiLight.intensity = lerp(lerp(0.1 * night, 0.45, fromNight), 1.4, toDay);
  fill.intensity = 0.5 * toDay;
  // The ground: on the globe its shader has the day and the night side, here only how dark the night is
  const lum = lerp(lerp(0.07 * night, 0.3, fromNight), 1, toDay);
  if (globe) groundLight.setRGB(1, 1, 1);
  else groundLight.setRGB(lum * (1 - 0.25 * cool), lum * (1 - 0.13 * warm - 0.18 * cool), lum * (1 - 0.32 * warm + 0.1 * cool));
  globeEarthUniforms.night.value = Math.min(0.25, 0.07 * night);
  lightGroundLines(Math.max(lum, 0.12)); // the lines on the ground: dim in the dark, still there
  // The haze of a visibility, and the stars: the brightest from when the sun is 4° down, all of them at 15°
  lightGround();
  realLight.haze.copy(REAL_HAZE.night).lerp(REAL_HAZE.dusk, fromNight).lerp(HAZE_DAY, toDay).lerp(REAL_HAZE.warm, 0.45 * warm);
  starUniforms.fade.value = 1 - smoothstep(s, -0.26, -0.07);
}

// The stars where they are at the shown time: catalogue directions turned with the sidereal time, into the scene
function updateStars(time = skyTime()) {
  if (!state.geo) return;
  const { frame } = state.geo;
  const gmst = sunPosition(time).gmst;
  const pos = celestialGroup.children[0].geometry.attributes.position;
  for (let i = 0; i < STARS.length / 4; i++) {
    const v = skyEcef(STARS[i * 4], STARS[i * 4 + 1], gmst);
    pos.setXYZ(i, dot(frame.x, v) * 0.98, dot(frame.y, v) * 0.98, dot(frame.up, v) * 0.98);
  }
  pos.needsUpdate = true;
  for (const label of starNameLabels) {
    const i = label.userData.star;
    label.position.set(pos.getX(i), pos.getY(i), pos.getZ(i));
  }
  requestRender();
}

// Range of the shown field, kept with the grid: showing a time again does not scan all values again
function dataRange() {
  const g = state.grid, f = g.data[g.param];
  if (g.rangeOf === f) return g.range;
  let lo = Infinity, hi = -Infinity;
  for (let n = 0; n < f.length; n++) {
    const v = f[n];
    if (v < lo) lo = v; // NaN compares false: skipped
    if (v > hi) hi = v;
  }
  g.rangeOf = f;
  g.range = [lo, hi];
  return g.range;
}

// Globe projection (Globe in the view bar): while it is on, every builder places its points through the globe
// mapper, which wraps the flat scene around the Earth (see globe.js). The vertical scale is then part of that
// placement instead of the scale of dataGroup, so changing it rebuilds the geometry. Off: flat, as before.
let globe = null;
// The globe needs the grid's projection in the volume shader, which has lon/lat, the rotated pole and the polar
// stereographic projection: another kind of grid stays flat
const globeFits = () => !state.grid?.proj || ['rotated', 'stereographic'].includes(state.grid.proj.kind);

function updateGlobeMapper() {
  const want = $('globeOn').checked && state.grid && state.geo && globeFits();
  // A new time of the same grid keeps the mapper (and the bounds computed with it)
  if (want && globe && globe.geo === state.geo && globe.vscale === vscale() && state.geo.globeBounds) return;
  globe = want ? makeGlobe(state.geo, state.grid.proj, vscale()) : null;
  dataGroup.scale.set(1, 1, globe ? 1 : vscale());
  state.geo && (state.geo.globeBounds = globe ? globeBounds() : null);
}

// A flat scene point (z unscaled) in dataGroup coordinates: on the globe, or as it is
const placePoint = (x, y, z) => (globe ? globe.place(x, y, z) : [x, y, z]);

// Places an array of flat xyz triples in place (globe mode only)
function placeAll(arr) {
  if (!globe) return arr;
  const out = [];
  for (let n = 0; n < arr.length; n += 3) {
    globe.place(arr[n], arr[n + 1], arr[n + 2], out);
    arr[n] = out[0]; arr[n + 1] = out[1]; arr[n + 2] = out[2];
  }
  return arr;
}

// A straight flat segment as `pieces` segments, so it follows the curvature on the globe
function pushSegment(pts, x0, y0, z0, x1, y1, z1, pieces) {
  const n = globe ? pieces : 1;
  for (let i = 0; i < n; i++) {
    const a = i / n, b = (i + 1) / n;
    pts.push(x0 + (x1 - x0) * a, y0 + (y1 - y0) * a, z0 + (z1 - z0) * a, x0 + (x1 - x0) * b, y0 + (y1 - y0) * b, z0 + (z1 - z0) * b);
  }
}

// Bounding box of the data on the globe (dataGroup = world coordinates there), from points on its outside
function globeBounds() {
  const { px, py, zmin, zmax } = state.geo;
  const box = new THREE.Box3(), v = new THREE.Vector3();
  for (let a = 0; a <= 16; a++) {
    for (let b = 0; b <= 16; b++) {
      const x = px[0] + ((px.at(-1) - px[0]) * a) / 16, y = py[0] + ((py.at(-1) - py[0]) * b) / 16;
      for (const z of [zmin, zmax]) box.expandByPoint(v.fromArray(globe.place(x, y, z)));
    }
  }
  return box;
}

// Bounding box of the data in world coordinates, flat or on the globe
function dataBounds(out = new THREE.Box3()) {
  if (state.geo.globeBounds) return out.copy(state.geo.globeBounds);
  const { px, py, zmin, zmax } = state.geo;
  const s = vscale();
  out.min.set(px[0], py[0], zmin * s);
  out.max.set(px.at(-1), py.at(-1), zmax * s);
  return out;
}

// The Earth's axis on the globe: a line through both poles, reaching beyond them, with N and S at its ends (the
// Earth hides the part inside it)
const axisGroup = new THREE.Group();
dataGroup.add(axisGroup);
let axisBuiltFor = null;
function buildEarthAxis() {
  if (axisBuiltFor === globe && (axisGroup.children.length > 0) === !!globe) return;
  axisBuiltFor = globe;
  disposeChildren(axisGroup);
  if (!globe) return;
  const out = 0.35 * EARTH_RADIUS; // beyond the surface
  const n = globe.placeLonLat(0, 90, out), s = globe.placeLonLat(0, -90, out);
  const geom = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([...s, ...n], 3));
  axisGroup.add(new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0xb8c8da, transparent: true, opacity: 0.55, fog: false })));
  for (const [text, lat] of [['N', 90], ['S', -90]]) {
    const label = makeLabel(text, EARTH_RADIUS * 0.06);
    label.position.fromArray(globe.placeLonLat(0, lat, out * 1.12));
    axisGroup.add(label);
  }
}

function rebuildAll() {
  computeGeo();
  updateGlobeMapper();
  buildEarthAxis();
  const g = state.grid;
  const [lo, hi] = dataRange();
  g.min = lo;
  g.max = hi;
  if ($('autoRange').checked) {
    $('rangeMin').value = Math.floor(lo);
    $('rangeMax').value = Math.ceil(hi);
  }
  for (const iso of state.isos) updateIsoRange(iso);
  setupSliceSliders();
  updateColormap();
  buildBox();
  buildGridCells();
  // Borders, the map under the data and the earth around it do not change with the time: an animation step or a
  // new time of the same area keeps them (rebuilding the borders alone takes a noticeable fraction of a second)
  const { lon0, lat0, kx, ky, zmin, ext } = state.geo;
  const staticKey = JSON.stringify([lon0, lat0, kx, ky, zmin, ext, g.lons[0], g.lons.at(-1), g.lats[0], g.lats.at(-1), g.nx, g.ny,
    g.crs, globe ? globe.vscale : 0, !!state.borders, $('baseLayer').value, groundLayer(), $('earthOn').checked]);
  if (staticKey !== state.staticKey) {
    state.staticKey = staticKey;
    buildBorders();
    buildGround();
    buildEarth();
  }
  buildSlices();
  for (const iso of state.isos) buildIso(iso);
  buildVolume();
  buildLayers();
  buildStreamlines();
  applyRenderMode();
  applyVScale();
  placeKnmiTower();
  updateHud();
}

// ---------------------------------------------------------------- volume

function disposeVolume() {
  if (!state.volume) return;
  volumeGroup.remove(state.volume.mesh);
  state.volume.mesh.geometry.dispose();
  state.volume.tex.dispose();
  state.volume.tex2?.dispose();
  volumeUniforms.vol2.value = null;
  for (const which of ['vel', 'vel2']) {
    state.volume[which]?.dispose();
    volumeUniforms[which].value = null;
  }
  volumeUniforms.advect.value = volumeUniforms.dissolve.value = 0;
  state.volume = null;
}

// Clouds moving with the wind (see CLOUD_WIND_OPTION): in the in-between frames of an animation the first time is
// read where the air came from and the second where it goes to, so a cloud travels from where it was to where it
// will be instead of fading out there and in here (which, drawn above a threshold, shrinks and grows it). For that
// the volume shader gets the wind of both times as a small texture: per point how far the air moves per hour
// along the grid's x and y, in parts of the data's width and depth. From the wind speed and direction (where it
// comes from, clockwise from true north, turned to the grid's north), at 96 points across at most: the wind is
// smooth. Levels as the volume texture has them: the levels themselves, or resampled to their heights.
function windVolume(g) {
  const geo = state.geo;
  if (g.windVol?.geo === geo) return g.windVol;
  const { nx, ny, nz, lons, lats, proj } = g, layer = nx * ny;
  const speed = g.data[g.advect.speed], dir = g.data[g.advect.dir];
  const cnx = Math.min(nx, 96), cny = Math.min(ny, 96);
  const byHeight = placedByHeight(g);
  const depth = byHeight ? 48 : nz;
  const kmPerHour = g.advect.toMs * 3.6, width = lons.at(-1) - lons[0], height = lats.at(-1) - lats[0];
  const { pz, zmin, zmax } = geo;
  const data = new Uint16Array(cnx * cny * depth * 2), du = new Float32Array(nz), dv = new Float32Array(nz);
  const half = THREE.DataUtils.toHalfFloat;
  for (let cj = 0; cj < cny; cj++) {
    const j = Math.round((cj * (ny - 1)) / Math.max(cny - 1, 1));
    for (let ci = 0; ci < cnx; ci++) {
      const i = Math.round((ci * (nx - 1)) / Math.max(cnx - 1, 1)), col = j * nx + i;
      // km per unit of the grid's x and y here, and the angle of true north from the grid's +y
      let kmx = 111.19 * Math.cos(lats[j] * DEG), kmy = 111.19, north = 0;
      if (proj) {
        if (proj.degrees === false) [kmx, kmy] = proj.kmPerUnit(lons[i], lats[j]);
        const [lon, lat] = proj.toGeo(lons[i], lats[j]);
        const [x2, y2] = proj.toRot(lon, Math.min(89.9, lat + 0.05));
        north = Math.atan2((x2 - lons[i]) * kmx, (y2 - lats[j]) * kmy);
      }
      kmx = Math.max(kmx, 1e-3);
      const ca = Math.cos(north), sa = Math.sin(north);
      for (let k = 0; k < nz; k++) {
        const s = speed[k * layer + col], d = dir[k * layer + col] * DEG;
        if (s !== s || d !== d) { du[k] = dv[k] = 0; continue; }
        const east = -s * Math.sin(d), northward = -s * Math.cos(d); // towards which the wind blows
        du[k] = ((east * ca + northward * sa) * kmPerHour) / kmx / width;
        dv[k] = ((-east * sa + northward * ca) * kmPerHour) / kmy / height;
      }
      for (let t = 0; t < depth; t++) {
        let u, v;
        if (!byHeight) {
          u = du[nz - 1 - t]; // the lowest level first, as in the volume texture
          v = dv[nz - 1 - t];
        } else {
          // At the height of this layer, between the levels around it (k = 0 is the highest level)
          const z = zmin + ((zmax - zmin) * t) / (depth - 1), h = (k) => pz[k * layer + col];
          let k = nz - 1;
          while (k > 0 && h(k - 1) < z) k--;
          if (k === 0 || z <= h(nz - 1)) { u = du[k]; v = dv[k]; }
          else {
            const f = THREE.MathUtils.clamp((z - h(k)) / Math.max(h(k - 1) - h(k), 1e-9), 0, 1);
            u = du[k] + (du[k - 1] - du[k]) * f;
            v = dv[k] + (dv[k - 1] - dv[k]) * f;
          }
        }
        const n = ((t * cny + cj) * cnx + ci) * 2;
        data[n] = half(u);
        data[n + 1] = half(v);
      }
    }
  }
  g.windVol = { geo, data, nx: cnx, ny: cny, depth };
  return g.windVol;
}

// The wind texture of the shown time ('vel') or of the next one ('vel2') in the volume, for this grid
function setVolumeWind(which, grid) {
  const v = state.volume;
  if (!v || v[`${which}Grid`] === grid) return;
  v[which]?.dispose();
  v[which] = grid?.advect ? createWindTexture(windVolume(grid)) : null;
  v[`${which}Grid`] = grid;
  volumeUniforms[which].value = v[which];
}

// In-between frames on the GPU: the next time goes into a second texture once per step, and every in-between
// frame only changes the blend between the two. Only while the volume is the only thing showing the values
// (isosurfaces, slices and streamlines need them on the CPU); returns false when it cannot be used.
function canBlendOnGpu() {
  return !!state.volume && $('renderMode').value === 'volume' && !sliceGroup.children.length && !streamlines.object.visible;
}

function prepareVolumeBlend(next) {
  ensureCloud(next);
  const v = state.volume, g = state.grid;
  if (!v || !sameShape(g, next) || v.geo !== state.geo) return false;
  const { pz, zmin, zmax } = state.geo;
  const byHeight = placedByHeight(next);
  if (byHeight && next.vmode === 'pressure') return false; // heights from the data differ per time
  const vol = resampleVolume(next.data[next.param], next.nx, next.ny, next.nz, pz, zmin, zmax, !byHeight, v.tex2?.image.data);
  if (vol.depth !== v.tex.image.depth) return false;
  if (v.tex2 && vol.data === v.tex2.image.data) v.tex2.needsUpdate = true;
  else {
    v.tex2?.dispose();
    v.tex2 = createVolumeTexture(vol, next.nx, next.ny);
  }
  v.nextGrid = next;
  volumeUniforms.vol2.value = v.tex2;
  // Moving with the wind over the hours between the two times (backwards when the next one is earlier)
  setVolumeWind('vel', g);
  setVolumeWind('vel2', next);
  const hours = (Date.parse(next.datetime) - Date.parse(g.datetime)) / 3.6e6;
  volumeUniforms.advect.value = v.vel && v.vel2 && Number.isFinite(hours) ? hours : 0;
  volumeUniforms.dissolve.value = g.advect && next.advect ? 1 : 0; // and each time's clouds keep their outline
  prepareLayersBlend(next);
  return true;
}

function setVolumeBlend(f, time) {
  volumeUniforms.blend.value = f;
  gpuTween = f > 0 ? { grid: state.grid, time } : null;
  requestRender();
}

function resetVolumeBlend() {
  volumeUniforms.blend.value = 0;
  gpuTween = null;
}

// A volume's box in the scene, and what its shader needs to know of the grid: the box around the data, on the
// globe the bounding box of the curved data. For the main volume and for those of the extra layers, which share
// these uniforms.
function placeVolumeMesh(mesh, g) {
  const { px, py, zmin, zmax } = state.geo;
  const wantGlobe = !!globe;
  if (('GLOBE' in mesh.material.defines) !== wantGlobe) { // (the define's value is '', so not its truth)
    if (wantGlobe) mesh.material.defines.GLOBE = ''; else delete mesh.material.defines.GLOBE;
    mesh.material.needsUpdate = true;
  }
  if (globe) {
    // The box is the bounding box of the curved data; the shader turns every sample back to the flat texture
    const b = state.geo.globeBounds, size = b.getSize(new THREE.Vector3());
    mesh.scale.copy(size);
    b.getCenter(mesh.position);
    const u = volumeUniforms, { frame, lon0, lat0, kx, ky } = state.geo;
    u.gBoxMin.value.copy(b.min);
    u.gBoxSize.value.copy(size);
    u.gFx.value.fromArray(frame.x); u.gFy.value.fromArray(frame.y); u.gUp.value.fromArray(frame.up);
    u.gR.value = EARTH_RADIUS;
    u.gVscale.value = globe.vscale;
    u.gGrid0.value.set(lon0, lat0);
    u.gK.value.set(kx, ky);
    u.gFlat0.value.set(px[0], py[0], zmin);
    u.gFlatSize.value.set(px.at(-1) - px[0], py.at(-1) - py[0], zmax - zmin);
    u.gRotated.value = g.proj?.kind === 'rotated' ? 1 : g.proj?.kind === 'stereographic' ? 2 : 0;
    if (g.proj?.kind === 'rotated') u.gPole.value.set(g.proj.lon0, g.proj.oLatP);
    if (g.proj?.kind === 'stereographic') {
      u.gPole.value.set(g.proj.lon0, 90); // its lon_0, turned by in the shader as a rotated pole's
      u.gStereo.value.set(g.proj.k, g.proj.e, g.proj.sign);
    }
  } else {
    mesh.scale.set(px.at(-1) - px[0], py.at(-1) - py[0], zmax - zmin);
    mesh.position.set((px[0] + px.at(-1)) / 2, (py[0] + py.at(-1)) / 2, (zmin + zmax) / 2);
  }
}

function buildVolume() {
  const g = state.grid;
  const placement = `${g?.nx}x${g?.ny}x${g?.nz}:${globe ? globe.vscale : 'flat'}`;
  // A new time of the same grid in the same place (same scene positions): only the values change, written into
  // the texture there is, without a new texture, mesh or shader set-up
  resetVolumeBlend();
  if (state.volume && g && state.volume.geo === state.geo && state.volume.placement === placement && $('renderMode').value !== 'iso') {
    // The next time was already put on the graphics card for the in-between frames: the textures swap roles
    if (state.volume.nextGrid === g && state.volume.tex2) {
      [state.volume.tex, state.volume.tex2] = [state.volume.tex2, state.volume.tex];
      state.volume.nextGrid = null;
      volumeUniforms.vol.value = state.volume.tex;
      volumeUniforms.vol2.value = state.volume.tex2;
      // And their winds
      const sv = state.volume;
      [sv.vel, sv.vel2, sv.velGrid, sv.vel2Grid] = [sv.vel2, sv.vel, sv.vel2Grid, sv.velGrid];
      volumeUniforms.vel.value = sv.vel;
      volumeUniforms.vel2.value = sv.vel2;
      setVolumeWind('vel', g);
      return;
    }
    state.volume.nextGrid = null;
    const { pz, zmin, zmax } = state.geo, tex = state.volume.tex;
    const byHeight = placedByHeight(g);
    const vol = resampleVolume(g.data[g.param], g.nx, g.ny, g.nz, pz, zmin, zmax, !byHeight, tex.image.data);
    if (vol.data === tex.image.data) {
      tex.needsUpdate = true;
      setVolumeWind('vel', g);
      return;
    }
  }
  disposeVolume();
  if (!g || g.nz < 2 || $('renderMode').value === 'iso') return;
  const { px, py, pz, zmin, zmax } = state.geo;
  // Evenly spaced model levels go into the texture as they are; anything placed at real heights is resampled
  const byHeight = placedByHeight(g);
  const vol = resampleVolume(g.data[g.param], g.nx, g.ny, g.nz, pz, zmin, zmax, !byHeight);
  const tex = createVolumeTexture(vol, g.nx, g.ny);
  volumeUniforms.vol.value = tex;
  volumeUniforms.texSize.value.set(g.nx, g.ny, vol.depth);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), volumeMaterial);
  placeVolumeMesh(mesh, g);
  mesh.renderOrder = 10;
  mesh.frustumCulled = false;
  volumeGroup.add(mesh);
  state.volume = { mesh, tex, geo: state.geo, placement };
  setVolumeWind('vel', g);
}

function applyRenderMode() {
  const mode = $('renderMode').value;
  isoGroup.visible = mode !== 'volume';
  volumeGroup.visible = mode !== 'iso';
  $('volumeOpts').hidden = mode === 'iso';
  if (volumeGroup.visible && !state.volume) buildVolume();
  if (isoGroup.visible) for (const iso of state.isos) if (iso.dirty) buildIso(iso);
}

function updateVolumeSettings() {
  volumeUniforms.style.value = Number($('volStyle').value);
  volumeUniforms.width.value = Number($('volWidth').value);
  const density = 10 ** Number($('volDensity').value); // log slider, 0.05 … 20
  volumeUniforms.density.value = density;
  $('volDensity').nextElementSibling.textContent = density.toFixed(density < 1 ? 2 : 1);
  volumeUniforms.steps.value = Number($('volSteps').value);
  updateVolumeColors();
}

// Colour-map range of the volume: the colour-bar range, or stretched over the values it fills.
function volumeColorRange() {
  const g = state.grid;
  const vis = state.isos.filter((i) => i.visible).slice(0, MAX_ISO_LINES);
  const lo = Number($('rangeMin').value), hi = Number($('rangeMax').value);
  if ($('volColor').value !== 'fit' || !g || !vis.length) return [lo, hi];
  const style = Number($('volStyle').value), w = Number($('volWidth').value), t = vis[0].value;
  if (style === 1) return [g.min, t];
  if (style === 0) return [t, g.max];
  const vals = vis.map((i) => i.value);
  return [Math.min(...vals) - 1.5 * w, Math.max(...vals) + 1.5 * w];
}

function updateVolumeColors() {
  const mode = $('volColor').value;
  const [lo, hi] = volumeColorRange();
  volumeUniforms.useCmap.value = mode === 'iso' ? 0 : 1;
  volumeUniforms.cmin.value = lo;
  volumeUniforms.cmax.value = hi;
  $('volCbarWrap').hidden = mode === 'iso';
  drawColorbar($('volColorbar'), $('colormap').value);
  $('volCbarMin').textContent = fmt(lo, 1);
  $('volCbarMax').textContent = fmt(hi, 1);
  $('volCbarUnit').textContent = state.grid?.unit || '';
}

// Streamlines for the derived wind: the wind vector per grid point from speed and direction (where the wind
// comes from, degrees clockwise from true north), turned to the scene. On a rotated pole grid north differs per
// point, so the angle between true north and grid north is taken at every column. Particles start where the
// volume is drawn: in 'fill above' only above the threshold, so they trace e.g. the jet stream.
const STREAM_CROSS_TIME = 12; // seconds for the fastest wind to cross the area
let streamWind = null; // { grid, u, v } of the last computed wind, reused when only the threshold changes

function buildStreamlines() {
  const g = state.grid;
  streamlines.object.visible = !!g?.wind && $('vcStream').checked;
  if (!g?.wind || !streamlines.object.visible) return;
  const { nx, ny, nz, lons, lats, proj } = g;
  const { px, py, pz, kx, ky } = state.geo;
  if (streamWind?.grid !== g) {
    const speed = g.data[g.wind.speed], dir = g.data[g.wind.dir];
    // Angle of true north in the scene per column (0 on a lon/lat grid, where north is +y everywhere)
    const north = new Float32Array(nx * ny);
    if (proj) {
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const [lon, lat] = proj.toGeo(lons[i], lats[j]);
        const [x2, y2] = proj.toRot(lon, Math.min(89.9, lat + 0.05));
        north[j * nx + i] = Math.atan2((x2 - lons[i]) * kx, (y2 - lats[j]) * ky);
      }
    }
    const u = new Float32Array(nx * ny * nz), v = new Float32Array(nx * ny * nz);
    for (let n = 0; n < u.length; n++) {
      const s = speed[n], d = dir[n] * DEG;
      if (s !== s || d !== d) { u[n] = v[n] = NaN; continue; }
      const east = -s * Math.sin(d), northward = -s * Math.cos(d); // towards which the wind blows
      const a = north[n % (nx * ny)], ca = Math.cos(a), sa = Math.sin(a);
      u[n] = east * ca + northward * sa;
      v[n] = -east * sa + northward * ca;
    }
    streamWind = { grid: g, u, v };
  }
  const speed = g.data[g.param];
  const vis = state.isos.filter((iso) => iso.visible);
  const t = vis[0]?.value, style = Number($('volStyle').value), width = Number($('volWidth').value);
  const volumeShown = $('renderMode').value !== 'iso' && t != null;
  const seedable = (n) => {
    const s = speed[n];
    if (s !== s) return false;
    if (!volumeShown) return true;
    if (style === 0) return s >= t;
    if (style === 1) return s <= t;
    return vis.slice(0, MAX_ISO_LINES).some((iso) => Math.abs(s - iso.value) <= 1.5 * width);
  };
  streamlines.setField({
    nx, ny, nz, u: streamWind.u, v: streamWind.v, speed, px, py, pz, seedable, crossTime: STREAM_CROSS_TIME,
    place: globe ? (x, y, z) => globe.place(x, y, z) : null, // on the globe the trails are placed there
  });
}
const DEG = Math.PI / 180;

// The grid cells in use (after averaging, on the native grid when loaded so): cell edges on the ground, and on
// the west and north walls a line per column and per loaded level. In pressure-altitude mode the level lines
// follow the actual heights along the wall.
function buildGridCells() {
  disposeChildren(gridGroup);
  gridGroup.visible = $('gridOn').checked;
  if (!state.grid || !gridGroup.visible) return;
  const { nx, ny, nz } = state.grid;
  const { px, py, pz, zmin, zmax, ext } = state.geo;
  // Cell edges halfway between the centres; the outer cells end at the box, which runs from centre to centre
  const edges = (c) => [c[0], ...Array.from({ length: c.length - 1 }, (_, n) => (c[n] + c[n + 1]) / 2), c.at(-1)];
  const ex = edges(px), ey = edges(py);
  const x0 = px[0], x1 = px.at(-1), y0 = py[0], y1 = py.at(-1);
  const zg = zmin - layerSize() * 0.0022; // just above the base map, below the borders
  const pts = [];
  for (const x of ex) pushSegment(pts, x, y0, zg, x, y1, zg, ny);
  for (const y of ey) pushSegment(pts, x0, y, zg, x1, y, zg, nx);
  // Walls: west (x = x0) and north (y = y1), where the level labels are. Lines of their own: the cells on the
  // ground are laid at the surface with the map (see walkLayers), these stay at the heights of the data
  const ground = pts.splice(0);
  for (const x of ex) pts.push(x, y1, zmin, x, y1, zmax);
  for (const y of ey) pts.push(x0, y, zmin, x0, y, zmax);
  for (let k = 0; k < nz; k++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = (k * ny + ny - 1) * nx + i;
      pts.push(px[i], y1, pz[a], px[i + 1], y1, pz[a + 1]);
    }
    for (let j = 0; j < ny - 1; j++) {
      const a = (k * ny + j) * nx;
      pts.push(x0, py[j], pz[a], x0, py[j + 1], pz[a + nx]);
    }
  }
  for (const part of [ground, pts]) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(placeAll(part), 3));
    const lines = new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0x9fb4c8, transparent: true, opacity: 0.18, depthWrite: false }));
    lines.userData.ground = part === ground;
    gridGroup.add(lines);
  }
  gridGroup.position.set(0, 0, 0);
  gridGroup.scale.set(1, 1, 1);
  gridGroup.updateMatrixWorld(true);
}

const boxBuilt = { geo: null, globe: null };
function buildBox() {
  // Only the layout and the globe mapper shape the box: a new time of the same grid keeps it
  if (boxBuilt.geo === state.geo && boxBuilt.globe === globe && boxGroup.children.length) {
    boxGroup.visible = $('boxOn').checked;
    return;
  }
  Object.assign(boxBuilt, { geo: state.geo, globe });
  disposeChildren(boxGroup);
  const { px, py, zmin, zmax } = state.geo;
  // Data all around the Earth on the globe: a box has no meaning there (its edges would loop at the poles). Of a
  // grid in degrees: one in lengths, like the radar's of 700 km, is not around the Earth by its numbers
  const inDegrees = state.grid.proj?.degrees !== false;
  if (globe && inDegrees && state.grid.lons.at(-1) - state.grid.lons[0] > 300) return;
  if (globe) {
    // The 12 edges, curved along the globe
    const x = [px[0], px.at(-1)], y = [py[0], py.at(-1)], z = [zmin, zmax], pts = [];
    for (const zz of z) {
      for (const yy of y) pushSegment(pts, x[0], yy, zz, x[1], yy, zz, 64);
      for (const xx of x) pushSegment(pts, xx, y[0], zz, xx, y[1], zz, 64);
    }
    for (const xx of x) for (const yy of y) pushSegment(pts, xx, yy, z[0], xx, yy, z[1], 1);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(placeAll(pts), 3));
    boxGroup.add(new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0x4a5868 })));
  } else {
    const box = new THREE.Box3(new THREE.Vector3(px[0], py[0], zmin), new THREE.Vector3(px.at(-1), py.at(-1), zmax));
    boxGroup.add(new THREE.Box3Helper(box, 0x4a5868));
  }
  boxGroup.visible = $('boxOn').checked;
}

function clipSegment(ax, ay, bx, by, r) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  const p = [-dx, dx, -dy, dy], q = [ax - r[0], r[2] - ax, ay - r[1], r[3] - ay];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
      else { if (t < t0) return null; if (t < t1) t1 = t; }
    }
  }
  return [ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy];
}

// Border lines in the grid's x/y: lon/lat, or rotated lon/lat for a native rotated pole grid (cached).
let bordersInGrid = { proj: null, lines: null };
function gridBorders(proj) {
  if (!proj) return state.borders;
  if (bordersInGrid.proj !== proj || bordersInGrid.src !== state.borders) {
    bordersInGrid = { proj, src: state.borders, lines: state.borders.map((line) => line.map(([lon, lat]) => proj.toRot(lon, lat))) };
  }
  return bordersInGrid.lines;
}

function buildBorders() {
  disposeChildren(mapGroup);
  if (!state.grid) return;
  const { lons, lats, proj } = state.grid;
  const { lon0, lat0, kx, ky, zmin, px, py, ext } = state.geo;
  const z = zmin - layerSize() * 0.002;
  if (state.borders) {
    const rect = [lons[0], lats[0], lons.at(-1), lats.at(-1)];
    const pts = [];
    for (const line of gridBorders(proj)) {
      for (let n = 1; n < line.length; n++) {
        if (proj?.degrees !== false && Math.abs(line[n][0] - line[n - 1][0]) > 180) continue; // wraps around the (rotated) date line
        const s = clipSegment(line[n - 1][0], line[n - 1][1], line[n][0], line[n][1], rect);
        if (s) pts.push((s[0] - lon0) * kx, (s[1] - lat0) * ky, z, (s[2] - lon0) * kx, (s[3] - lat0) * ky, z);
      }
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(placeAll(pts), 3));
    mapGroup.add(new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0xc8d3de })));
  }
  mapGroup.visible = $('bordersOn').checked;
}

// ---------------------------------------------------------------- WMS base map

// Vector base map (Base map → Land and sea): drawn in a worker (vectorworker.js), which fetches the Natural Earth
// file itself; on the main thread only without one, once the file of the borders is there
const vectorWorker = (() => {
  try {
    if (typeof OffscreenCanvas === 'undefined') return null;
    return new Worker(new URL('./vectorworker.js', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
})();
const vectorJobs = new Map();
let vectorJobId = 0;
vectorWorker?.addEventListener('message', ({ data }) => {
  const job = vectorJobs.get(data.id);
  vectorJobs.delete(data.id);
  if (data.error) job?.reject(new Error(data.error));
  else job?.resolve(data.bitmap);
});
vectorWorker?.addEventListener('error', (e) => {
  for (const job of vectorJobs.values()) job.reject(new Error(e.message || 'worker failed'));
  vectorJobs.clear();
});
function drawVectorBitmap(bbox, proj, width, height) {
  if (!vectorWorker) return Promise.reject(new Error('no worker'));
  const id = ++vectorJobId;
  return new Promise((resolve, reject) => {
    vectorJobs.set(id, { resolve, reject });
    vectorWorker.postMessage({ id, url: BORDERS_URL, bbox, proj: proj?.params ?? null, width, height });
  });
}
let resolveVectorData;
const vectorData = new Promise((res) => (resolveVectorData = res));

// The vector map of an area in grid coordinates ([x0, y0, x1, y1]: lon/lat, or rotated lon/lat with proj), as a
// texture cached per slot like the WMS images; size: the width in pixels (the height follows the area)
function vectorMapTexture(slot, bbox, proj, size) {
  const [x0, y0, x1, y1] = bbox;
  const width = size, height = Math.max(64, Math.min(size, Math.round((size * (y1 - y0)) / Math.max(x1 - x0, 1e-9))));
  const key = `${VECTOR_LAYER}|${bbox.map((v) => v.toFixed(4)).join(',')}|${proj?.proj4 ?? ''}|${width}x${height}`;
  const current = state.mapTex[slot];
  if (current?.url === key) return current.promise;
  current?.tex?.dispose();
  const entry = { url: key, tex: null };
  entry.promise = drawVectorBitmap(bbox, proj, width, height)
    .catch((e) => {
      // Without the worker (or OffscreenCanvas): drawn here, which holds up the view for a moment
      console.warn('Vector base map drawn on the main thread:', e.message);
      return vectorData.then(() => {
        state.land ??= landPolygons(topojson, state.worldTopo);
        return drawVectorMap({ land: state.land, borders: state.borders, width, height, ...gridProjection(bbox, proj, width, height) });
      });
    })
    .then((image) => {
      const bitmap = typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap;
      const tex = bitmap ? new THREE.Texture(image) : new THREE.CanvasTexture(image);
      if (bitmap) tex.flipY = false; // the worker flipped it already (WebGL does not flip bitmaps)
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      tex.needsUpdate = true;
      entry.tex = tex;
      return tex;
    })
    .catch((e) => {
      console.warn('Vector base map could not be drawn', e);
      if (state.mapTex[slot] === entry) delete state.mapTex[slot];
      return null;
    });
  state.mapTex[slot] = entry;
  return entry.promise;
}

// One cached texture per slot, so the map under the data and the earth surface do not replace each other
function getMapTexture(url, slot = 'ground') {
  const current = state.mapTex[slot];
  if (current?.url === url) return current.promise;
  current?.tex?.dispose();
  const entry = { url, tex: null };
  entry.promise = new THREE.TextureLoader().loadAsync(url)
    .then((tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      entry.tex = tex;
      return tex;
    })
    .catch((e) => {
      console.warn('Base map could not be loaded', e);
      if (state.mapTex[slot] === entry) delete state.mapTex[slot];
      return null;
    });
  state.mapTex[slot] = entry;
  return entry.promise;
}

// Ground plane under the cube, textured with a WMS GetMap image in the grid's CRS: CRS:84 (plain
// lon/lat) or the rotated pole projection of a native grid, so the image maps linearly onto x/y.
function buildGround() {
  disposeChildren(groundGroup);
  if (!state.grid) return;
  const { lons, lats, proj } = state.grid;
  const { px, py, zmin, ext } = state.geo;
  const w = px.at(-1) - px[0], h = py.at(-1) - py[0];
  const mat = new THREE.MeshBasicMaterial({
    color: 0x18212b, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2,
  });
  const cx = (px[0] + px.at(-1)) / 2, cy = (py[0] + py.at(-1)) / 2, zg = zmin - layerSize() * 0.003;
  if (globe) addNightShading(mat); // shaded like the Earth around it
  const plane = globe ? new THREE.PlaneGeometry(w, h, 96, 96) : new THREE.PlaneGeometry(w, h);
  if (globe) {
    // Each vertex to its place on the globe (the plane's own coordinates are relative to the centre of the data)
    const pos = plane.attributes.position, out = [];
    for (let n = 0; n < pos.count; n++) {
      globe.place(cx + pos.getX(n), cy + pos.getY(n), zg, out);
      pos.setXYZ(n, out[0], out[1], out[2]);
    }
    plane.computeBoundingSphere();
  }
  const ground = new THREE.Mesh(plane, mat);
  if (!globe) ground.position.set(cx, cy, zg);
  else {
    // For the fine grid while walking (see walkGrid): in the flat scene's x and y, placed on the globe
    const g = globe;
    ground.userData.regrid = {
      x0: px[0], x1: px.at(-1), y0: py[0], y1: py.at(-1), key: g,
      at: (r) => [...flatXY(camera.position), r, r],
      place: (x, y, out) => g.place(x, y, zg, out),
      uv: (x, y, out) => { out[0] = (x - px[0]) / w; out[1] = (y - py[0]) / h; },
      xy: (x, y, out) => { out[0] = x; out[1] = y; },
    };
  }
  groundGroup.add(ground);

  const layer = groundLayer();
  if (!layer) return;
  if (layer === PLAIN_LAYER) {
    plainGround(mat, 1);
    return;
  }
  const iw = 1536, ih = Math.min(2048, Math.round((iw * h) / w));
  const url = `${WMS_URL}SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${encodeURIComponent(layer)}&STYLES=` +
    `&CRS=${proj ? encodeURIComponent(`PROJ4:${proj.proj4}`) : 'CRS:84'}&BBOX=${lons[0]},${lats[0]},${lons.at(-1)},${lats.at(-1)}` +
    `&WIDTH=${iw}&HEIGHT=${ih}&FORMAT=image/png&TRANSPARENT=FALSE`;
  const texture = layer === VECTOR_LAYER
    ? vectorMapTexture('ground', [lons[0], lats[0], lons.at(-1), lats.at(-1)], proj, 2048)
    : getMapTexture(url);
  texture.then((tex) => {
    if (!tex || ground.parent !== groundGroup) return;
    mat.map = tex;
    groundColour(mat, (c) => c.setScalar(Number($('mapBrightness').value)));
    mat.needsUpdate = true;
    requestRender();
  });
}

// Earth surface around the data: the base map continued over about seven times the data area, with faint
// degree lines, a little below the map under the data, and darker than it. A reference for height and motion
// when flying low. In the grid's coordinates, like the map under the data.
const EARTH_SIZE = 7; // times the width and height of the data area
const EARTH_BRIGHTNESS = 0.12; // times the map brightness (in linear colour, so this is about 40% as bright as seen): darker than the data area

function buildEarth() {
  disposeChildren(earthGroup);
  earthGroup.visible = $('earthOn').checked;
  if (!state.grid || !earthGroup.visible) return;
  if (globe) {
    buildGlobeEarth();
    return;
  }
  const { lons, lats, proj } = state.grid;
  const { lon0, lat0, kx, ky, zmin, ext } = state.geo;
  const half = (EARTH_SIZE - 1) / 2;
  const dLon = lons.at(-1) - lons[0], dLat = lats.at(-1) - lats[0];
  // Around the data area, limited to the coordinate range of the CRS (a grid in lengths has no such range)
  const around = [lons[0] - half * dLon, lats[0] - half * dLat, lons.at(-1) + half * dLon, lats.at(-1) + half * dLat];
  const bbox = proj?.degrees === false ? around
    : [Math.max(-180, around[0]), Math.max(-90, around[1]), Math.min(180, around[2]), Math.min(90, around[3])];
  const sx = (v) => (v - lon0) * kx, sy = (v) => (v - lat0) * ky;
  const w = sx(bbox[2]) - sx(bbox[0]), h = sy(bbox[3]) - sy(bbox[1]);
  const z = zmin - ext * 0.006; // below the map under the data, so that one stays on top

  // Not in the depth haze: the haze colour would lighten it again
  const mat = new THREE.MeshBasicMaterial({ color: 0x10161c, fog: false, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4 });
  const earth = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
  earth.position.set((sx(bbox[0]) + sx(bbox[2])) / 2, (sy(bbox[1]) + sy(bbox[3])) / 2, z);
  earthGroup.add(earth);

  // Degree lines: a reference for motion also without a base map
  const step = niceStep(Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]), 24);
  const pts = [];
  for (let v = Math.ceil(bbox[0] / step) * step; v <= bbox[2]; v += step) pts.push(sx(v), sy(bbox[1]), z, sx(v), sy(bbox[3]), z);
  for (let v = Math.ceil(bbox[1] / step) * step; v <= bbox[3]; v += step) pts.push(sx(bbox[0]), sy(v), z, sx(bbox[2]), sy(v), z);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const lines = new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0x8fa3b8, transparent: true, opacity: 0.12, depthWrite: false, fog: false }));
  earthGroup.add(lines);

  const layer = $('baseLayer').value;
  if (!layer) return;
  if (layer === PLAIN_LAYER) {
    plainGround(mat, 0.85); // a little darker than the data area
    return;
  }
  const iw = 2048, ih = Math.max(64, Math.min(2048, Math.round((iw * h) / w)));
  const url = `${WMS_URL}SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${encodeURIComponent(layer)}&STYLES=` +
    `&CRS=${proj ? encodeURIComponent(`PROJ4:${proj.proj4}`) : 'CRS:84'}&BBOX=${bbox.join(',')}` +
    `&WIDTH=${iw}&HEIGHT=${ih}&FORMAT=image/png&TRANSPARENT=FALSE`;
  const texture = layer === VECTOR_LAYER ? vectorMapTexture('earth', bbox, proj, 2048) : getMapTexture(url, 'earth');
  texture.then((tex) => {
    if (!tex || earth.parent !== earthGroup) return;
    mat.map = tex;
    groundColour(mat, (c) => c.setScalar(Number($('mapBrightness').value) * EARTH_BRIGHTNESS));
    mat.needsUpdate = true;
    requestRender();
  });
}

// The whole Earth in globe mode: a lon/lat grid on the sphere, just below the map under the data, with the
// base map of the whole world (CRS:84) and faint degree lines. With the sun on, the night side is darker.
const globeEarthUniforms = { sunDir: { value: new THREE.Vector3(0, 0, 1) }, sunOn: { value: 0 }, night: { value: 0.25 } }; // night: how light the night side is
const GLOBE_LAYER = 'countryfilled'; // a base layer of the whole world
// On the globe, the night side darker when the sun is on: the light from the direction of the sun on the radial
// normal (for the Earth around the data and the map under it)
function addNightShading(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.sunDir = globeEarthUniforms.sunDir;
    shader.uniforms.sunOn = globeEarthUniforms.sunOn;
    shader.uniforms.nightSide = globeEarthUniforms.night;
    shader.uniforms.globeCentre = { value: new THREE.Vector3(...globe.centre) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec3 globeCentre;\nvarying vec3 vRadial;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRadial = (modelMatrix * vec4(position, 1.0)).xyz - globeCentre;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 sunDir;\nuniform float sunOn, nightSide;\nvarying vec3 vRadial;')
      .replace('#include <map_fragment>', `#include <map_fragment>
        if (sunOn > 0.5) diffuseColor.rgb *= mix(nightSide, 1.0, smoothstep(-0.08, 0.12, dot(normalize(vRadial), normalize(sunDir))));`);
  };
  mat.customProgramCacheKey = () => 'globe-night';
}

// The size the small height offsets between the layers on the ground (earth, map, borders, grid) scale with: on
// the globe at most that of a 6000 km area, as data covering the whole Earth would push them hundreds of km apart
const layerSize = () => (globe ? Math.min(state.geo.ext, 6000) : state.geo.ext);

function buildGlobeEarth() {
  const { zmin, ext } = state.geo;
  const h = (zmin - layerSize() * 0.006) * globe.vscale; // below the map under the data
  const NLON = 256, NLAT = 128;
  const pos = new Float32Array((NLON + 1) * (NLAT + 1) * 3), uv = new Float32Array((NLON + 1) * (NLAT + 1) * 2), out = [];
  for (let j = 0; j <= NLAT; j++) {
    for (let i = 0; i <= NLON; i++) {
      const lon = -180 + (360 * i) / NLON, lat = -90 + (180 * j) / NLAT, n = j * (NLON + 1) + i;
      globe.placeLonLat(lon, lat, h, out);
      pos.set(out, n * 3);
      uv.set([i / NLON, j / NLAT], n * 2);
    }
  }
  const index = [];
  for (let j = 0; j < NLAT; j++) {
    for (let i = 0; i < NLON; i++) {
      const a = j * (NLON + 1) + i, b = a + 1, c = a + NLON + 1, d = c + 1;
      index.push(a, b, d, a, d, c);
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geom.setIndex(index);
  const mat = new THREE.MeshBasicMaterial({ color: 0x10161c, fog: false, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 4 });
  addNightShading(mat);
  const earth = new THREE.Mesh(geom, mat);
  earth.frustumCulled = false;
  {
    // For the fine grid while walking (see walkGrid): in lon and lat, placed on the globe; r km is r / 111.19°
    // of latitude, and more of longitude away from the equator
    const g = globe, { lon0, lat0, kx, ky } = state.geo, proj = state.grid.proj;
    earth.userData.regrid = {
      x0: -180, x1: 180, y0: -90, y1: 90, key: g,
      at: (r) => {
        const u = g.unplace(camera.position.x, camera.position.y, camera.position.z), deg = r / 111.19;
        return [u.lon, u.lat, deg / Math.max(Math.cos(THREE.MathUtils.degToRad(u.lat)), 0.05), deg];
      },
      place: (lon, lat, out) => g.placeLonLat(lon, lat, h, out),
      uv: (lon, lat, out) => { out[0] = (lon + 180) / 360; out[1] = (lat + 90) / 180; },
      xy: (lon, lat, out) => {
        const [gx, gy] = proj ? proj.toRot(lon, lat) : [lon0 + ((lon - lon0 + 540) % 360) - 180, lat];
        out[0] = (gx - lon0) * kx;
        out[1] = (gy - lat0) * ky;
      },
    };
  }
  earthGroup.add(earth);

  // Degree lines every 15°, just above the map under the data (which can cover the whole Earth)
  const hl = (state.geo.zmin - layerSize() * 0.0025) * globe.vscale;
  const pts = [];
  for (let lon = -180; lon < 180; lon += 15) for (let lat = -90; lat < 90; lat += 2) pts.push(...globe.placeLonLat(lon, lat, hl), ...globe.placeLonLat(lon, lat + 2, hl));
  for (let lat = -75; lat <= 75; lat += 15) for (let lon = -180; lon < 180; lon += 2) pts.push(...globe.placeLonLat(lon, lat, hl), ...globe.placeLonLat(lon + 2, lat, hl));
  const lineGeom = new THREE.BufferGeometry();
  lineGeom.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  earthGroup.add(new THREE.LineSegments(lineGeom, new THREE.LineBasicMaterial({ color: 0x8fa3b8, transparent: true, opacity: 0.22, depthWrite: false, fog: false })));

  // The selected base layer may cover only Europe (empty elsewhere): the globe uses a world layer, and the map
  // under the data keeps the selected one
  if (!$('baseLayer').value) return;
  if ($('baseLayer').value === PLAIN_LAYER) {
    plainGround(mat, 0.85);
    return;
  }
  const vector = $('baseLayer').value === VECTOR_LAYER; // the same vector map around the data, a little darker
  const url = `${WMS_URL}SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=${GLOBE_LAYER}&STYLES=` +
    '&CRS=CRS:84&BBOX=-180,-90,180,90&WIDTH=4096&HEIGHT=2048&FORMAT=image/png&TRANSPARENT=FALSE';
  (vector ? vectorMapTexture('globe', [-180, -90, 180, 90], null, 4096) : getMapTexture(url, 'globe')).then((tex) => {
    if (!tex || earth.parent !== earthGroup) return;
    mat.map = tex;
    groundColour(mat, (c) => c.setScalar(Number($('mapBrightness').value) * (vector ? 0.7 : 0.35))); // darker than the data area, which stays on top
    mat.needsUpdate = true;
    requestRender();
  });
}

// Extent (lon/lat) of each base layer, from the capabilities: a layer that does not cover the data (e.g. a Europe
// map for global data) is replaced by the world layer under the data
const baseLayerExtent = new Map();
const BASE_LAYER_DEFAULT_EXTENT = [-38.17, 29.93, 72.01, 72.69]; // the default Europe layer, until the capabilities are read

// The lon/lat range of the data (on a rotated grid: of its edges)
function dataLonLatBounds() {
  const { lons, lats, proj } = state.grid;
  if (!proj) return [lons[0], lats[0], lons.at(-1), lats.at(-1)];
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (let k = 0; k <= 16; k++) {
    const x = lons[0] + ((lons.at(-1) - lons[0]) * k) / 16, y = lats[0] + ((lats.at(-1) - lats[0]) * k) / 16;
    for (const [gx, gy] of [[x, lats[0]], [x, lats.at(-1)], [lons[0], y], [lons.at(-1), y]]) {
      const [lon, lat] = proj.toGeo(gx, gy);
      b[0] = Math.min(b[0], lon); b[1] = Math.min(b[1], lat); b[2] = Math.max(b[2], lon); b[3] = Math.max(b[3], lat);
    }
  }
  return b;
}

// The base layer for the map under the data: the selected one, or the world layer when that does not cover it
function groundLayer() {
  const layer = $('baseLayer').value;
  if (!layer || layer === GLOBE_LAYER) return layer;
  const ext = baseLayerExtent.get(layer) ?? (layer === 'knmi_animated_gif_background_europe_elevation_1km_combined' ? BASE_LAYER_DEFAULT_EXTENT : null);
  if (!ext) return layer;
  // Kept when it covers most of the data (a little beyond its edge just shows the background colour)
  const [w, s, e, n] = dataLonLatBounds();
  const overlap = Math.max(0, Math.min(e, ext[2]) - Math.max(w, ext[0])) * Math.max(0, Math.min(n, ext[3]) - Math.max(s, ext[1]));
  return overlap >= 0.6 * Math.max((e - w) * (n - s), 1e-6) ? layer : GLOBE_LAYER;
}

async function loadBaseLayers() {
  const sel = $('baseLayer');
  let layers = [];
  try {
    const r = await fetch(`${WMS_URL}SERVICE=WMS&REQUEST=GetCapabilities`);
    const doc = new DOMParser().parseFromString(await r.text(), 'text/xml');
    const child = (el, tag) => [...el.children].find((c) => c.localName === tag)?.textContent;
    layers = [...doc.getElementsByTagNameNS('*', 'Layer')]
      .map((l) => {
        const g = [...l.children].find((c) => c.localName === 'EX_GeographicBoundingBox');
        const ext = g && ['westBoundLongitude', 'southBoundLatitude', 'eastBoundLongitude', 'northBoundLatitude'].map((k) => Number(child(g, k)));
        return { name: child(l, 'Name'), title: child(l, 'Title'), ext: ext?.every(Number.isFinite) ? ext : null };
      })
      .filter((l) => l.name);
    for (const l of layers) if (l.ext) baseLayerExtent.set(l.name, l.ext);
  } catch (e) {
    console.warn('Could not read baselayers capabilities', e);
    return;
  }
  const current = sel.value;
  sel.innerHTML = '';
  sel.append(option('', 'None'));
  sel.append(option(VECTOR_LAYER, 'Land and sea (vector, Natural Earth)'));
  sel.append(option(PLAIN_LAYER, 'Plain ground (no map)'));
  for (const l of layers) sel.append(option(l.name, l.title && l.title !== l.name ? l.title : l.name));
  sel.value = current === VECTOR_LAYER || current === PLAIN_LAYER || layers.some((l) => l.name === current) ? current : '';
  if (state.grid) buildGround(); // now the layer's extent is known (see groundLayer)
}

async function loadBorders() {
  try {
    const topo = await fetchJSON(BORDERS_URL, { retries: 1 });
    state.borders = topojson.mesh(topo, topo.objects.countries).coordinates;
    state.worldTopo = topo; // for the vector base map, when it has to be drawn on the main thread
    resolveVectorData();
    if (state.grid) buildBorders();
  } catch (e) {
    console.warn('Could not load borders', e);
  }
}

// ---------------------------------------------------------------- slices

function setupSliceSliders() {
  const { nx, ny, nz } = state.grid;
  const set = (id, max, def) => {
    const el = $(id);
    const prevMax = Number(el.max), prev = Number(el.value);
    el.max = max;
    el.value = prevMax === max && prev <= max ? prev : def;
  };
  set('sliceZ', nz - 1, 0); // 0 = lowest level, so the slider moves the slice upwards
  set('sliceX', nx - 1, Math.floor(nx / 2));
  set('sliceY', ny - 1, Math.floor(ny / 2));
}

// Builds a slice surface; mapper(u, v) returns grid indices [i, j, k].
function sliceGeometry(nu, nv, mapper) {
  const { nx, ny, data, param } = state.grid;
  const { px, py, pz } = state.geo;
  const field = data[param];
  const pos = new Float32Array(nu * nv * 3), val = new Float32Array(nu * nv), ijk = new Float32Array(nu * nv * 3);
  for (let v = 0; v < nv; v++) {
    for (let u = 0; u < nu; u++) {
      const [i, j, k] = mapper(u, v);
      const n = v * nu + u, p = (k * ny + j) * nx + i;
      pos.set(placePoint(px[i], py[j], pz[p]), n * 3);
      ijk.set([i, j, k], n * 3);
      val[n] = field[p] === field[p] ? field[p] : -1e30;
    }
  }
  const idx = [];
  for (let v = 0; v < nv - 1; v++) {
    for (let u = 0; u < nu - 1; u++) {
      const a = v * nu + u, b = a + 1, c = a + nu, d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geom.setAttribute('value', new THREE.BufferAttribute(val, 1));
  geom.setAttribute('ijk', new THREE.BufferAttribute(ijk, 3));
  geom.setIndex(idx);
  return geom;
}

// Axis text for an x or y value: °E/°N, rotated degrees on a native rotated pole grid, or the grid's own x and y
// (km) on a native grid in lengths.
const axisText = (v, axis, digits = 2) => {
  const n = typeof v === 'number' ? fmt(v, digits) : v, proj = state.grid?.proj;
  if (proj?.degrees === false) return `${axis} ${n} ${proj.unit}`;
  return proj ? `${n}° r${axis === 'x' ? 'lon' : 'lat'}` : `${n}°${axis === 'x' ? 'E' : 'N'}`;
};

function buildSlices() {
  disposeChildren(sliceGroup);
  const g = state.grid;
  if (!g) return;
  const { nx, ny, nz, levels, lons, lats } = g;
  const kz = nz - 1 - Number($('sliceZ').value), ix = Number($('sliceX').value), jy = Number($('sliceY').value);
  $('sliceZOut').textContent = `lvl ${levels[kz]}`;
  $('sliceXOut').textContent = axisText(lons[ix], 'x');
  $('sliceYOut').textContent = axisText(lats[jy], 'y');
  const add = (geom) => sliceGroup.add(new THREE.Mesh(geom, sliceMaterial));
  if ($('sliceZOn').checked) add(sliceGeometry(nx, ny, (u, v) => [u, v, kz]));
  if (nz > 1 && $('sliceXOn').checked) add(sliceGeometry(ny, nz, (u, v) => [ix, u, v]));
  if (nz > 1 && $('sliceYOn').checked) add(sliceGeometry(nx, nz, (u, v) => [u, jy, v]));
}

// ---------------------------------------------------------------- isosurfaces

const DEFAULT_ISO_COLORS = ['#ff8c1a', '#3fa7ff', '#5ad16b', '#e05cff'];

function addIso(value = 10, color) {
  const iso = { value, color: color || DEFAULT_ISO_COLORS[state.isos.length % DEFAULT_ISO_COLORS.length], visible: true, mesh: null };
  const row = document.createElement('div');
  row.className = 'iso-row';
  row.innerHTML = `
    <input type="checkbox" checked title="Show this threshold value: its isosurface and its part of the volume">
    <input type="range" step="0.1" min="-80" max="40" title="The threshold value, in the parameter's unit: where the isosurface lies, and what the volume is filled above, below or around">
    <input type="number" step="0.1" title="The threshold value, in the parameter's unit: type it for a value the slider does not reach exactly">
    <input type="color" title="The colour of this isosurface, and of its band with Volume colour: Isosurface colours">
    <button class="icon" title="Remove this threshold value">✕</button>
    <div class="tri"></div>`;
  const [chk, range, num, col, del] = row.querySelectorAll('input, button');
  iso.el = { row, range, num, info: row.querySelector('.tri') };
  range.value = num.value = value;
  col.value = iso.color;

  let queued = false;
  const setValue = (v) => {
    if (!Number.isFinite(v)) return;
    iso.value = v;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; buildIso(iso); updateIsoLines(); });
  };
  range.addEventListener('input', () => { num.value = range.value; setValue(Number(range.value)); });
  num.addEventListener('input', () => { range.value = num.value; setValue(Number(num.value)); });
  chk.addEventListener('change', () => { iso.visible = chk.checked; buildIso(iso); updateIsoLines(); });
  col.addEventListener('input', () => {
    iso.color = col.value;
    iso.mesh?.material.color.set(iso.color);
    updateIsoLines();
  });
  del.addEventListener('click', () => {
    disposeIso(iso);
    row.remove();
    state.isos.splice(state.isos.indexOf(iso), 1);
    updateIsoLines();
  });

  $('isoList').append(row);
  state.isos.push(iso);
  if (state.grid) {
    updateIsoRange(iso);
    buildIso(iso);
  }
  updateIsoLines();
  return iso;
}

function updateIsoRange(iso) {
  const { min, max } = state.grid;
  const step = (max - min) > 50 ? 0.5 : 0.1;
  iso.el.range.min = Math.floor(min);
  iso.el.range.max = Math.ceil(max);
  iso.el.range.step = step;
  iso.el.range.value = iso.value;
}

function disposeIso(iso) {
  if (!iso.mesh) return;
  isoGroup.remove(iso.mesh);
  iso.mesh.geometry.dispose();
  iso.mesh.material.dispose();
  iso.mesh = null;
}

// Isosurfaces of large grids are computed in a worker, so sliders stay smooth; small grids directly, which
// is faster than copying the field. Only the newest value is computed: while the worker is busy, a newer
// value waits and replaces older waiting ones. The previous surface stays until the new one arrives. While
// only the volume is shown the surface is not computed at all; it is built when the isosurface is shown.
const WORKER_MIN_POINTS = 500000;
const isoWorker = (() => {
  try {
    return new Worker(new URL('./isoworker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    console.warn('No isosurface worker, computing on the main thread', e);
    return null;
  }
})();
let isoRequest = 0, gridUid = 0, workerFieldKey = null, isoWorkerFailed = false;
const isoRequests = new Map(); // request id → iso

// Identifies the field and heights the worker has: the grid, the parameter and the vertical coordinate
const isoFieldKey = (g) => `${(g.uid ??= ++gridUid)}:${g.param}:${g.vmode}:${state.geo.zmax}`;

function sendFieldToWorker(g, key) {
  if (workerFieldKey === key) return;
  const { px, py, pz } = state.geo;
  isoWorker.postMessage({ type: 'field', key, field: g.data[g.param], nx: g.nx, ny: g.ny, nz: g.nz, px, py, pz }); // copied
  workerFieldKey = key;
}

isoWorker?.addEventListener('message', ({ data }) => {
  const iso = isoRequests.get(data.id);
  isoRequests.delete(data.id);
  if (!iso) return;
  iso.busy = false;
  const g = state.grid;
  const current = g && state.isos.includes(iso) && iso.visible && !iso.dirty && isoGroup.visible;
  if (!current) return;
  if (data.error) {
    // Not again in the worker (that would repeat the error): compute this one on the main thread
    console.warn('Isosurface worker failed, computing on the main thread:', data.error);
    computeIsoHere(iso);
    return;
  }
  // Also a surface of the previous time of the same grid (an in-between frame while animating): shown, as the
  // newest one would otherwise never arrive while the frames keep coming; then the newest is computed
  const layout = (key) => key.slice(key.indexOf(':'));
  if (data.key === isoFieldKey(g) || layout(data.key) === layout(isoFieldKey(g))) showIsoResult(iso, data, data.ms);
  // A newer value (or another grid) was asked for meanwhile: compute that one now
  if (iso.wanted !== data.value || data.key !== isoFieldKey(g)) requestIso(iso);
});
// The worker could not be started or loaded (e.g. an old cached module): from now on compute on the main thread
for (const type of ['error', 'messageerror']) {
  isoWorker?.addEventListener(type, (e) => {
    console.warn(`Isosurface worker ${type}, computing on the main thread from now on`, e);
    isoWorkerFailed = true;
    const waiting = [...new Set(isoRequests.values())];
    isoRequests.clear();
    for (const iso of waiting) {
      iso.busy = false;
      if (state.isos.includes(iso)) buildIso(iso);
    }
  });
}

function requestIso(iso) {
  const g = state.grid;
  iso.wanted = iso.value;
  if (iso.busy) return; // the result handler asks again for the newest value
  const key = isoFieldKey(g);
  sendFieldToWorker(g, key);
  const id = ++isoRequest;
  iso.busy = true;
  isoRequests.set(id, iso);
  iso.el.info.textContent = 'computing…';
  isoWorker.postMessage({ type: 'build', id, key, value: iso.value });
}

function buildIso(iso) {
  const g = state.grid;
  if (!g || !iso.visible || g.nz < 2) {
    disposeIso(iso);
    iso.el.info.textContent = g && g.nz < 2 ? 'need ≥ 2 levels' : '';
    return;
  }
  if (!isoGroup.visible) {
    // Only the volume is shown: compute the surface when it is shown
    disposeIso(iso);
    iso.dirty = true;
    iso.el.info.textContent = 'computed when the isosurface is shown';
    return;
  }
  iso.dirty = false;
  if (isoWorker && !isoWorkerFailed && g.nx * g.ny * g.nz >= WORKER_MIN_POINTS) {
    requestIso(iso);
    return;
  }
  computeIsoHere(iso);
}

function computeIsoHere(iso) {
  const g = state.grid;
  const { px, py, pz } = state.geo;
  const t0 = performance.now();
  try {
    const r = marchingCubes(g.data[g.param], g.nx, g.ny, g.nz, iso.value, px, py, pz);
    showIsoResult(iso, r, performance.now() - t0);
  } catch (e) {
    console.error(e);
    disposeIso(iso);
    iso.el.info.textContent = `isosurface failed: ${e.message}`;
  }
}

function showIsoResult(iso, r, ms) {
  disposeIso(iso);
  requestRender();
  const tris = r.indices.length / 3;
  iso.el.info.textContent = tris ? `${tris.toLocaleString()} triangles · ${ms.toFixed(0)} ms` : 'value not crossed in this cube';
  if (!tris) return;
  if (globe) {
    // Normals first: they are turned at the flat position of their vertex
    const P = r.positions, N = r.normals, out = [];
    for (let n = 0; n < P.length; n += 3) {
      globe.mapNormal(P[n], P[n + 1], P[n + 2], N[n], N[n + 1], N[n + 2], out);
      N[n] = out[0]; N[n + 1] = out[1]; N[n + 2] = out[2];
    }
    placeAll(P);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(r.positions, 3));
  geom.setAttribute('ijk', new THREE.BufferAttribute(r.ijk, 3));
  geom.setIndex(new THREE.BufferAttribute(r.indices, 1));
  geom.setAttribute('normal', new THREE.BufferAttribute(r.normals, 3));
  const opacity = Number($('isoOpacity').value);
  const mat = new THREE.MeshStandardMaterial({
    color: iso.color, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide,
    transparent: opacity < 1, opacity,
  });
  iso.mesh = new THREE.Mesh(geom, mat);
  iso.mesh.userData.iso = iso;
  // Depth pre-pass: when semi-transparent, only the front-most layer of the surface is blended,
  // instead of all layers in arbitrary triangle order (which shows up as streaks).
  const prepass = new THREE.Mesh(geom, isoDepthMaterial);
  prepass.renderOrder = 1; // after the opaque ground/borders, before transparent objects
  prepass.visible = opacity < 1;
  iso.mesh.add(prepass);
  iso.prepass = prepass;
  isoGroup.add(iso.mesh);
}

// Particle starting points follow the threshold, but only once the slider settles: on a large grid finding
// them takes a moment
let streamlineTimer = 0;
function scheduleStreamlines() {
  clearTimeout(streamlineTimer);
  streamlineTimer = setTimeout(() => { if (state.grid?.wind) { buildStreamlines(); requestRender(); } }, 250);
}

function updateIsoLines() {
  if (state.grid?.wind) scheduleStreamlines();
  const vis = state.isos.filter((i) => i.visible).slice(0, MAX_ISO_LINES);
  const on = $('isoLinesOn').checked;
  sliceUniforms.isoCount.value = on ? vis.length : 0;
  volumeUniforms.isoCount.value = vis.length;
  vis.forEach((iso, n) => {
    sliceUniforms.isoValues.value[n] = iso.value;
    sliceUniforms.isoColors.value[n].fromArray(hexToRgb(iso.color));
  });
  drawCbar();
  updateHud();
}

// ---------------------------------------------------------------- appearance

function updateColormap() {
  const name = $('colormap').value;
  if (sliceUniforms.cmap.value.userData.name !== name) { // a new texture only for another colour map
    sliceUniforms.cmap.value.dispose();
    sliceUniforms.cmap.value = makeColormapTexture(name);
    sliceUniforms.cmap.value.userData.name = name;
  }
  sliceUniforms.vmin.value = Number($('rangeMin').value);
  sliceUniforms.vmax.value = Number($('rangeMax').value);
  sliceUniforms.interval.value = Number($('contourInterval').value);
  sliceUniforms.showContours.value = $('contoursOn').checked ? 1 : 0;
  sliceUniforms.opacity.value = Number($('sliceOpacity').value);
  sliceMaterial.depthWrite = sliceUniforms.opacity.value >= 0.99;
  drawCbar();
}

function drawCbar() {
  const lo = Number($('rangeMin').value), hi = Number($('rangeMax').value);
  const marks = state.isos.filter((i) => i.visible).map((i) => ({ t: (i.value - lo) / (hi - lo), color: i.color }));
  drawColorbar($('colorbar'), $('colormap').value, marks);
  $('cbarMin').textContent = fmt(lo, 1);
  $('cbarMax').textContent = fmt(hi, 1);
  $('cbarUnit').textContent = state.grid?.unit || '';
  updateVolumeColors();
}

function makeLabel(text, height) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const fs = 44;
  ctx.font = `${fs}px system-ui, sans-serif`;
  c.width = Math.ceil(ctx.measureText(text).width) + 12;
  c.height = fs + 12;
  ctx.font = `${fs}px system-ui, sans-serif`;
  ctx.fillStyle = '#c8d3de';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 6, c.height / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true, fog: false }));
  sprite.scale.set((height * c.width) / c.height, height, 1);
  return sprite;
}

function niceStep(range, maxTicks) {
  for (const s of [0.25, 0.5, 1, 2, 5, 10, 20, 50]) if (range / s <= maxTicks) return s;
  return 100;
}

function buildLabels() {
  disposeChildren(labelGroup);
  if (!state.grid) return;
  labelGroup.visible = $('labelsOn').checked;
  const { lons, lats, levels, vmode } = state.grid;
  const { px, py, lon0, lat0, kx, ky, ext, zmin, zmax, levelSpacing } = state.geo;
  // On the globe at most the size for a 6000 km area: global data would otherwise get labels of 1000 km
  const size = globe ? Math.min(ext, 6000) : ext;
  const s = vscale(), h = size * 0.028, z0 = zmin * s, pad = size * 0.04;
  // On the globe, data reaching far towards a pole gets its longitude labels along the latitude nearest the
  // equator (not at the pole, where they would all meet), and data all around the Earth its latitude labels
  // along the meridian nearest 0° and its levels at the equator
  // (grids in degrees only: the x and y of a grid in lengths, like the radar's, are not angles)
  const inDegrees = state.grid.proj?.degrees !== false;
  const nearPole = globe && inDegrees && (lats[0] < -60 || lats.at(-1) > 60), allAround = globe && inDegrees && lons.at(-1) - lons[0] > 300;
  const clampTo = (v, a, b) => Math.min(Math.max(v, a), b);
  const lonLabelY = nearPole ? (clampTo(0, lats[0], lats.at(-1)) - lat0) * ky : py[0] - pad;
  const latLabelX = allAround ? (clampTo(0, lons[0], lons.at(-1)) - lon0) * kx : px[0] - pad * 1.6;
  const add = (text, x, y, z) => {
    const l = makeLabel(text, h);
    if (globe) l.position.fromArray(globe.place(x, y, z / s)); // z comes scaled; the globe scales it itself
    else l.position.set(x, y, z);
    labelGroup.add(l);
  };
  const lonStep = niceStep(lons.at(-1) - lons[0], 6);
  for (let l = Math.ceil(lons[0] / lonStep) * lonStep; l <= lons.at(-1); l += lonStep) add(axisText(`${+l.toFixed(2)}`, 'x'), (l - lon0) * kx, lonLabelY, z0);
  const latStep = niceStep(lats.at(-1) - lats[0], 6);
  for (let l = Math.ceil(lats[0] / latStep) * latStep; l <= lats.at(-1); l += latStep) add(axisText(`${+l.toFixed(2)}`, 'y'), latLabelX, (l - lat0) * ky, z0);

  // Vertical axis on the north-west corner; for data reaching a pole, on the west edge at the latitude nearest the equator
  const x = allAround ? latLabelX : px[0] - pad, y = nearPole ? lonLabelY : py.at(-1) + pad;
  const vkind = state.grid.vkind;
  if (allAround) {
    // All around the Earth: level labels at one spot would only pile up in front of the data
  } else if (vkind === 'pressure' || vkind === 'height') {
    // A label per level at its height, skipping levels too close to the previous label
    const text = verticalInfo(state.grid).text;
    let lastZ = -Infinity;
    for (let k = levels.length - 1; k >= 0; k--) {
      const z = state.geo.pz[k * state.grid.nx * state.grid.ny] * s;
      if (z - lastZ < 1.4 * h && k !== 0) continue;
      add(text(levels[k]), x, y, z);
      lastZ = z;
    }
  } else if (vmode === 'pressure' || placedByHeight(state.grid)) {
    const kmMax = zmax / KM_SCALE, step = niceStep(kmMax, Math.max(1, Math.min(8, Math.floor((zmax * s) / (1.4 * h)))));
    for (let km = 0; km <= kmMax; km += step) add(`${km} km`, x, y, km * KM_SCALE * s);
  } else {
    // Pick a level step that leaves at least ~1.4 label heights between labels.
    const nz = levels.length, room = (nz - 1) * levelSpacing * s;
    const step = [1, 2, 5, 10, 20, 40, 80].find((st) => room / Math.max(1, (nz - 1) / st) >= 1.4 * h) ?? 100;
    for (let k = 0; k < nz; k++) {
      const end = k === 0 || k === nz - 1, nearEnd = Math.min(k, nz - 1 - k) < step / 2;
      // Round level numbers when every level is loaded; with a vertical step every step-th loaded level
      const pick = levels[1] - levels[0] > 1 ? k % step === 0 : levels[k] % step === 0;
      if (end || (pick && !nearEnd)) add(`L${levels[k]}`, x, y, (nz - 1 - k) * levelSpacing * s);
    }
  }
}

let globeRebuildTimer = 0;
function applyVScale() {
  const s = vscale();
  if (globe && globe.vscale !== s) {
    // On the globe the vertical scale is part of every placed point: rebuild once the slider settles
    clearTimeout(globeRebuildTimer);
    globeRebuildTimer = setTimeout(() => state.grid && rebuildAll(), 150);
  } else if (!globe) {
    dataGroup.scale.z = s;
    if (state.geo) placeKnmiTower(); // stretched with the heights
  }
  // The labels depend on the grid layout (kept in state.geo), the vertical scale and the globe, not on the time
  // (on the globe the mapper, which carries the vertical scale; it is replaced when that changes)
  if (labelsBuilt.geo !== state.geo || labelsBuilt.s !== s || labelsBuilt.globe !== globe || !labelGroup.children.length) {
    buildLabels();
    Object.assign(labelsBuilt, { geo: state.geo, s, globe });
  }
  syncViewControls();
}
const labelsBuilt = { geo: null, s: 0, globe: null };

// Data covering a large part of the Earth on the globe: the view is centred on the Earth itself, with north up
// (orbiting, and flying around, about the Earth's axis), instead of on the data with its local vertical up
function earthCentred() {
  if (!globe || !state.grid || !state.geo) return false;
  const [w, s, e, n] = dataLonLatBounds();
  return e - w >= 150 || n - s >= 100;
}
const SCENE_Z = new THREE.Vector3(0, 0, 1), ORBIT_Y = new THREE.Vector3(0, 1, 0);
// The Earth's axis (towards the north pole) in the scene
function northAxis(out = new THREE.Vector3()) {
  const { frame } = state.geo;
  return out.set(frame.x[2], frame.y[2], frame.up[2]).normalize();
}
// The camera's up direction, which is also the axis the orbit controls turn about
function setOrbitUp(up) {
  if (camera.up.equals(up)) return;
  camera.up.copy(up);
  controls._quat.setFromUnitVectors(camera.up, ORBIT_Y); // OrbitControls computes these once, from camera.up
  controls._quatInverse.copy(controls._quat).invert();
}

// view (optional, e.g. from a preset): { azimuth (where the camera is, degrees clockwise from grid north),
// elevation (degrees above the horizontal), distance (× the fitted distance) }
// A new view (see fitCameraOrbit); looking around goes on from it
function fitCamera(view = null) {
  const looking = look.active;
  leaveLook();
  fitCameraOrbit(view);
  if (looking) startLook();
}
function fitCameraOrbit(view = null) {
  stopWalk(); // a new view replaces the walk,
  walkLayers(false); // and the ground it was on
  stopFlight(); // a new view starts at rest, with the mouse
  if (flight.active) {
    flight.active = false;
    controls.enabled = true;
  }
  if (!state.geo) return;
  if (globe && earthCentred()) {
    // Most of the Earth: looking at its centre from above the data's longitude, near the equator, north up
    const north = northAxis();
    setOrbitUp(north);
    const centre = new THREE.Vector3(...globe.centre), { frame } = state.geo;
    const v = ecefOf(frame.lon, 12); // a little north of the equator
    const dir = new THREE.Vector3(dot(frame.x, v), dot(frame.y, v), dot(frame.up, v)).normalize();
    const d = earthFitDistance();
    controls.target.copy(centre);
    camera.position.copy(centre).addScaledVector(dir, d);
    camera.near = d / 500;
    camera.far = Math.max(d * 20, EARTH_RADIUS * 12);
    camera.updateProjectionMatrix();
    controls.update();
    return;
  }
  setOrbitUp(SCENE_Z);
  if (globe) {
    // Around the curved data, with the far plane beyond the whole Earth
    const sphere = dataBounds(tmpBox).getBoundingSphere(tmpSphere);
    const d = sphere.radius * 2.2;
    controls.target.copy(sphere.center);
    camera.position.set(sphere.center.x - d * 0.35, sphere.center.y - d * 0.95, sphere.center.z + d * 0.55);
    if (view) placeCamera(view, sphere.center, d);
    camera.near = d / 500;
    camera.far = Math.max(d * 20, EARTH_RADIUS * 12);
  } else {
    const { ext, zmin, zmax } = state.geo;
    const s = vscale(), zmid = ((zmin + zmax) / 2) * s;
    const d = Math.max(ext, (zmax - zmin) * s) * 1.5;
    controls.target.set(0, 0, zmid);
    camera.position.set(-d * 0.35, -d * 0.95, zmid + d * 0.55);
    if (view) placeCamera(view, controls.target, d);
    camera.near = fitNear = d / 500;
    camera.far = d * 20;
  }
  camera.updateProjectionMatrix();
  controls.update();
}

function placeCamera({ azimuth = 200, elevation = 28.5, distance = 1 }, target, d) {
  const az = THREE.MathUtils.degToRad(azimuth), el = THREE.MathUtils.degToRad(elevation), r = d * 1.14 * distance; // 1.14: the default offset
  camera.position.set(target.x + r * Math.sin(az) * Math.cos(el), target.y + r * Math.cos(az) * Math.cos(el), target.z + r * Math.sin(el));
}

// The controls in the 3D view mirror panel controls: the parameter shown, the first isosurface value and the
// vertical scale. They change the panel controls, which stay the single source of truth.
function syncViewControls() {
  const keep = (el) => el === document.activeElement; // do not overwrite what the user is typing or dragging
  // Copies the options of a panel select and shows the loaded value (or the panel value before anything is loaded)
  const mirror = (src, sel, shown) => {
    const same = sel.options.length === src.options.length && [...src.options].every((o, n) => sel.options[n].value === o.value);
    if (!same) {
      sel.innerHTML = '';
      for (const o of src.options) sel.append(option(o.value, o.textContent));
    }
    if (!keep(sel)) sel.value = shown != null && [...src.options].some((o) => o.value === shown) ? shown : src.value;
  };
  mirror($('parameter'), $('vcParam'), state.grid?.selection ?? state.grid?.param);
  // Streamlines toggle, only for the derived wind
  $('vcStreamWrap').hidden = !state.grid?.wind;
  $('vcCloudWrap').hidden = !state.grid?.cloud; // the critical relative humidity, only for the derived clouds
  const sameInstance = state.grid && state.grid.instance === $('instance').value;
  mirror($('datetime'), $('vcTime'), sameInstance ? state.grid.datetime : null);
  const t = $('vcTime');
  $('vcTimePrev').disabled = t.selectedIndex <= 0;
  $('vcTimeNext').disabled = t.selectedIndex < 0 || t.selectedIndex >= t.options.length - 1;
  $('vcStop').disabled = !anim.playing && t.value === firstTime(); // already at the start
  $('vcNow').disabled = !anim.playing && t.value === nowTime(); // already there
  updateStepButtons();

  const iso = state.isos[0];
  $('vcThresholdWrap').hidden = !iso;
  if (iso) {
    const range = $('vcThreshold'), num = $('vcThresholdNum');
    for (const a of ['min', 'max', 'step']) range[a] = iso.el.range[a];
    num.step = iso.el.range.step;
    if (!keep(range)) range.value = iso.value;
    if (!keep(num)) num.value = iso.value;
    $('vcUnit').textContent = state.grid?.unit || '';
  }

  // Render style: isosurface, or the volume with its style ('both' shows as the volume style)
  if (!keep($('vcRender'))) $('vcRender').value = $('renderMode').value === 'iso' ? 'iso' : `vol-${$('volStyle').value}`;

  // Volume density, only for the volume
  $('vcDensityWrap').hidden = $('renderMode').value === 'iso';
  if (!keep($('vcDensity'))) $('vcDensity').value = $('volDensity').value;
  $('vcDensityOut').textContent = $('volDensity').nextElementSibling.textContent;

  if (!keep($('vcVscale'))) $('vcVscale').value = $('vscale').value;
}

// "levels 1–90", "levels 1–88 every 3", "300–850 hPa (3 levels)", "10000–100 m (9 levels)"
function levelsText(g) {
  const first = g.levels[0], last = g.levels.at(-1);
  if (g.vkind === 'pressure' || g.vkind === 'height') return `${first}–${last} ${verticalInfo(g).unit} (${g.nz} levels)`;
  const step = g.nz > 1 ? g.levels[1] - g.levels[0] : 1;
  return `levels ${first}–${last}${step > 1 ? ` every ${step}` : ''}`;
}

// The HUD describes the loaded time: in-between frames (shown on the time line) leave it as it is, so it does not
// change several times a second while animating
function updateHud() {
  syncViewControls();
  const g = state.grid;
  if (!g) { $('hud').innerHTML = ''; return; }
  if (g.shownTime) return;
  const isoTxt = state.isos.filter((i) => i.visible).map((i) => `${fmt(i.value)} ${g.unit}`).join(', ');
  $('hud').innerHTML =
    `<b>${g.wind ? `wind (${g.wind.speed} + ${g.wind.dir})` : g.cloud ? `cloud fraction (from ${g.cloud.t} + ${g.cloud.td}, RHc ${g.cloudRh}%)` : g.param}</b> · ${g.datetime || ''}<br>` +
    `run ${g.instance || '–'} · ${levelsText(g)} · ${g.nx}×${g.ny}×${g.nz}` +
    `${g.proj ? ` · native ${g.proj.name} grid` : ''}<br>` +
    `read ${fmtCount(g.valuesRead)} values (${g.sourceSize.join('×')} × ${g.nz} levels${Object.keys(g.data).length > 1 ? ` × ${Object.keys(g.data).length} parameters` : ''})` +
    `${g.valuesMissing ? `, ${fmtCount(g.valuesMissing)} without data` : ''}` +
    `${g.stride > 1 ? ` · shown as ${fmtCount(g.nx * g.ny * g.nz)} points (${g.stride}×${g.stride} averaged)` : ''}<br>` +
    `range ${fmt(g.min)} … ${fmt(g.max)} ${g.unit}` + (isoTxt ? `<br>isosurface ${isoTxt}` : '') +
    (sunState.dir ? `<br>sun ${sunState.elevation >= 0 ? `${fmt(sunState.elevation, 0)}° above` : `${fmt(-sunState.elevation, 0)}° below`} the horizon, azimuth ${fmt(sunState.azimuth, 0)}°` : '') +
    (moonState.dir ? `<br>moon ${moonState.elevation >= 0 ? `${fmt(moonState.elevation, 0)}° above` : `${fmt(-moonState.elevation, 0)}° below`} the horizon, ${fmt(moonState.illuminated * 100, 0)}% lit` : '');
}

// ---------------------------------------------------------------- picking

const raycaster = new THREE.Raycaster();
const tri = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
const triIjk = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

function pick() {
  const tip = $('tooltip');
  const g = state.grid;
  if (!g) { tip.hidden = true; return; }
  const show = (lines) => { tip.innerHTML = lines.join('<br>'); tip.hidden = false; };
  // With fog and mist: an airfield under the mouse goes first
  const airfield = fogOn() ? airfieldUnderPointer() : null;
  if (airfield) { show(fogUnderPointer()); return; }
  raycaster.setFromCamera(pointer, camera);
  const targets = [...sliceGroup.children, ...isoGroup.children];
  const hit = raycaster.intersectObjects(targets, false)[0];
  if (!hit) {
    // No surface or slice under the mouse: the visibility at the ground there, with fog and mist
    const lines = fogUnderPointer();
    if (lines) show(lines);
    else tip.hidden = true;
    return;
  }
  const geom = hit.object.geometry, pos = geom.getAttribute('position'), ijkAttr = geom.getAttribute('ijk');
  const { a, b, c } = hit.face;
  [a, b, c].forEach((v, n) => { tri[n].fromBufferAttribute(pos, v); triIjk[n].fromBufferAttribute(ijkAttr, v); });
  const local = hit.object.worldToLocal(hit.point.clone());
  const ijk = THREE.Triangle.getInterpolation(local, tri[0], tri[1], tri[2], triIjk[0], triIjk[1], triIjk[2], new THREE.Vector3());
  const iso = hit.object.userData.iso;
  const value = iso ? iso.value : sampleField(g.data[g.param], ijk.x, ijk.y, ijk.z);
  const x = lerpArr(g.lons, ijk.x), y = lerpArr(g.lats, ijk.y);
  const [lon, lat] = g.proj ? g.proj.toGeo(x, y) : [x, y];
  const lines = [
    `<b>${fmt(value, 2)} ${g.unit}${windSpeedAlso(value, g.unit, g.wind ? 'wind speed' : g.param)}</b>${iso ? ' (isosurface)' : ''}`,
    `${fmt(lon, 3)}°E ${fmt(lat, 3)}°N`,
    ...(g.proj ? [g.proj.degrees === false ? `grid x ${fmt(x, 1)} y ${fmt(y, 1)} ${g.proj.unit}` : `grid ${fmt(x, 3)}° rlon ${fmt(y, 3)}° rlat`] : []),
    g.vkind === 'pressure' || g.vkind === 'height'
      ? `${fmt(lerpArr(g.levels, ijk.z), g.vkm === 1 ? 2 : 0)} ${verticalInfo(g).unit}`
      : `model level ${fmt(lerpArr(g.levels, ijk.z), 1)}${g.vmode === 'heights' && g.levelKm ? ` ≈ ${fmt(lerpArr(g.levelKm, ijk.z), 2)} km` : ''}`,
  ];
  if (g.wind) {
    const n = (Math.round(ijk.z) * g.ny + Math.round(ijk.y)) * g.nx + Math.round(ijk.x);
    const d = g.data[g.wind.dir][n];
    if (d === d) lines.splice(1, 0, `wind from ${fmt(d, 0)}°`);
  }
  if (g.cloud) {
    const t = sampleField(g.data[g.cloud.t], ijk.x, ijk.y, ijk.z), td = sampleField(g.data[g.cloud.td], ijk.x, ijk.y, ijk.z);
    const unit = paramUnit(g.cloud.t);
    const rh = g.data[CLOUD_RH_PARAM] ? sampleField(g.data[CLOUD_RH_PARAM], ijk.x, ijk.y, ijk.z) : NaN;
    if (t === t && td === td) lines.splice(1, 0, `T ${fmt(t, 1)} · Td ${fmt(td, 1)}${unit ? ` ${unit}` : ''}${rh === rh ? ` · RH ${fmt(rh, 0)}%` : ''}`);
  }
  const p = g.data[g.pressureParam];
  if (p) {
    const hpa = sampleField(p, ijk.x, ijk.y, ijk.z);
    lines.push(`${fmt(hpa, 1)} hPa ≈ ${fmt(isaAltitudeKm(hpa), 2)} km`);
  }
  if (fogOn()) {
    const m = fogVisibilityAt(x, y); // the model's visibility at the ground under it
    if (m === m) lines.push(`visibility at the ground ${visibilityText(m)}${m < 15000 ? ` (${visibilityName(m)})` : ''}`);
  }
  tip.innerHTML = lines.join('<br>');
  tip.hidden = false;
}

canvas.addEventListener('pointermove', (e) => {
  const r = canvas.getBoundingClientRect();
  pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  const tip = $('tooltip');
  tip.style.left = `${e.clientX - r.left + 14}px`;
  tip.style.top = `${e.clientY - r.top + 14}px`;
  pickPending = true;
});
canvas.addEventListener('pointerleave', () => ($('tooltip').hidden = true));

// ---------------------------------------------------------------- UI wiring

for (const name of COLORMAP_NAMES) $('colormap').append(option(name, name));

for (const id of ['isoOpacity', 'sliceOpacity', 'volWidth', 'volSteps', 'mapBrightness', 'hazeAmount']) {
  const el = $(id), out = el.nextElementSibling;
  const show = () => (out.textContent = Number(el.step) >= 1 ? el.value : Number(el.value).toFixed(2));
  el.addEventListener('input', show);
  show();
}

$('applyUrl').addEventListener('click', applyUrl);
const setBBox = (b) => ['bboxW', 'bboxS', 'bboxE', 'bboxN'].forEach((id, n) => ($(id).value = b[n]));
$('defaultDomain').addEventListener('click', () => {
  setBBox(parseCubeUrl(DEFAULT_URL).bbox);
  $('stride').value = 'auto'; // a preset may have left a coarse step that would ruin the small area
  loadData();
});
// Model domain extent from the instance (or collection) metadata, rounded outwards.
function fullDomainBBox() {
  const inst = state.instances.find((i) => i.id === $('instance').value);
  const bbox = (inst || state.collection)?.extent?.spatial?.bbox?.[0];
  if (!bbox) return null;
  const round = (v, up) => (up ? Math.ceil(v * 100) : Math.floor(v * 100)) / 100;
  return bbox.map((v, n) => round(v, n >= 2));
}

$('fullDomain').addEventListener('click', () => {
  const bbox = fullDomainBBox();
  if (!bbox) {
    setStatus('No spatial extent in the collection metadata', true);
    return;
  }
  setBBox(bbox);
  loadData();
});

async function applyPreset(p) {
  hideError();
  const retry = () => applyPreset(p);
  if (p.collectionUrl && p.collectionUrl !== state.collectionUrl) {
    state.abort?.abort();
    $('collectionUrl').value = p.collectionUrl;
    const loader = startLoader({ phase: 'metadata' });
    try {
      await loadCollection(p.collectionUrl, { parameter: p.parameter, crs: p.crs });
    } catch (e) {
      console.error(e);
      // Nothing of the new collection was loaded: show the URL of the one still shown, not the one that failed
      $('collectionUrl').value = state.collectionUrl || '';
      setStatus(`Could not open ${p.collectionUrl}. ${e.message}. ${state.collectionUrl ? `Still showing ${state.collectionUrl}` : 'Nothing is shown'}`, true, { retry });
      return;
    } finally {
      loader.stop();
    }
  }
  if (!state.collection) {
    setStatus('Collection metadata not loaded yet', true);
    return;
  }
  if (p.crs != null) {
    if (p.crs === 'native' && !state.native) {
      setStatus('This collection does not offer its native grid (crs=native)', true);
      return;
    }
    $('gridCrs').value = p.crs === 'native' ? state.native.crs : '';
  }
  const bbox = p.bbox === 'full' ? fullDomainBBox() : p.bbox;
  if (bbox) setBBox(bbox);
  if (p.parameter) {
    if (![...$('parameter').options].some((o) => o.value === p.parameter)) { // derived ones are listed when possible
      const what = { [WIND_OPTION]: 'wind speed and direction', [CLOUD_OPTION]: 'air temperature and dew point', [CLOUD_WIND_OPTION]: 'air temperature, dew point and wind' }[p.parameter];
      setStatus(what ? `This collection has no ${what}` : `Parameter ${p.parameter} not in this collection`, true);
      return;
    }
    $('parameter').value = p.parameter;
  }
  if (p.stride != null) $('stride').value = String(p.stride);
  if (p.levelStep != null) $('levelStep').value = String(p.levelStep);
  if (p.levelsPerRequest != null) $('levelsPerRequest').value = p.levelsPerRequest;
  $('vmode').value = p.vmode ?? 'heights'; // presets without it draw the model levels at their height
  $('serverResolution').value = p.resolution ? p.resolution.join('x') : ''; // presets without it use the server's grid
  if (p.gridCells != null) $('gridOn').checked = p.gridCells; // drawn when the data is shown
  $('minimapOn').checked = p.minimap ?? false; // the minimap and the compass: presets without it hide them
  minimap.key = '';
  $('boxOn').checked = p.box ?? true; // the box around the data: presets without it show it
  boxGroup.visible = $('boxOn').checked;
  if (p.earth != null) $('earthOn').checked = p.earth;
  if (p.globe != null) $('globeOn').checked = p.globe;
  if (p.baseLayer != null && [...$('baseLayer').options].some((o) => o.value === p.baseLayer)) $('baseLayer').value = p.baseLayer;
  if (p.sun != null) $('sunOn').checked = p.sun;
  if (p.starNames != null) $('starNamesOn').checked = p.starNames;
  if (p.tween != null) $('tweenStep').value = String(p.tween);
  if (p.frameTime != null) $('vcSpeed').value = String(p.frameTime); // ms per time of the animation
  if (p.tour != null && !p.tour && tour.active) stopTour();
  if (p.sky != null) {
    $('skyOn').checked = p.sky;
    skyGroup.visible = celestialGroup.visible = p.sky;
  }
  if (p.concurrency != null) $('concurrency').value = p.concurrency;
  $('vcPrefetch').value = String(p.prefetch ?? 2); // times loaded ahead while animating
  $('bgLoad').checked = p.bgLoad ?? false; // the other times in the background: presets without it switch it off
  $('realLightOn').checked = p.realLight ?? false; // the light as it really is at the time: presets without it switch it off
  if (p.smooth) $('smoothOn').checked = true; // the volumes with fewer pixels when frames take long; presets never switch it off
  if (p.levels === 'all') {
    $('levelFrom').value = $('levelFrom').min || 1;
    $('levelTo').value = $('levelTo').max || 90;
  } else if (p.levels) {
    [$('levelFrom').value, $('levelTo').value] = p.levels;
  }
  applyStyle(p);
  if (!(await loadData({ retry }))) return; // not loaded: the view stays as it was
  $('vcWalkVisibility').value = String(p.visibility ?? 0); // presets without it: off
  fitCamera(p.view); // a preset starts with its own view (or the default one)
  if (p.tour) {
    $('vcTour').checked = true;
    // tour: true, 'slow' for Fly around slow, 'plane' or 'plane-slow' for Fly around as a plane, 'ship' for Fly
    // around as a space ship, 'still' for View from space
    tour.slow = p.tour === 'slow' || p.tour === 'plane-slow';
    tour.still = p.tour === 'still';
    tour.ship = p.tour === 'ship';
    startTour(p.tour === 'plane' || p.tour === 'plane-slow' || p.tour === 'ship');
  }
  if (p.walkHeight != null) $('vcWalkHeight').value = String(p.walkHeight);
  if (p.walk) startWalk();
  if (p.play && !anim.playing) startAnimation();
}

// The look of a preset (or CLOUD_STYLE): how the values are drawn, their colours, threshold and vertical scale.
// volColor, colormap, range and quality fall back to the defaults; the others stay as they are when not given.
function applyStyle(p) {
  if (p.renderMode) {
    $('renderMode').value = p.renderMode;
    applyRenderMode();
  }
  if (p.volStyle != null) $('volStyle').value = p.volStyle;
  $('volColor').value = p.volColor ?? 'fit'; // presets without them use the defaults
  $('colormap').value = p.colormap ?? 'turbo';
  $('autoRange').checked = !p.range;
  $('rangeMin').disabled = $('rangeMax').disabled = !p.range;
  if (p.range) [$('rangeMin').value, $('rangeMax').value] = p.range; // otherwise set from the data when shown
  updateColormap();
  if (p.cloudRh != null) {
    $('vcCloudRh').value = p.cloudRh;
    $('vcCloudRhOut').textContent = `${p.cloudRh}%`;
  }
  if (p.density != null) $('volDensity').value = Math.log10(p.density); // the slider is logarithmic
  // The volume's quality (ray-marching steps); presets without it use the default
  $('volSteps').value = p.quality ?? $('volSteps').defaultValue;
  $('volSteps').dispatchEvent(new Event('input')); // its read-out
  if (p.threshold != null) {
    const iso = state.isos[0] || addIso(p.threshold);
    iso.value = p.threshold;
    iso.el.range.value = iso.el.num.value = p.threshold;
    if (!iso.visible) iso.el.row.querySelector('input[type=checkbox]').click();
  }
  if (p.vscale) {
    // The choice of the Vertical scale nearest to it
    const choices = [...$('vscale').options].map((o) => Number(o.value));
    $('vscale').value = String(choices.reduce((a, b) => (Math.abs(b - p.vscale) < Math.abs(a - p.vscale) ? b : a)));
  }
  updateVolumeSettings();
  updateIsoLines();
  applyVScale();
}

// The current look, as applyStyle takes it
function currentStyle() {
  return {
    renderMode: $('renderMode').value,
    volStyle: $('volStyle').value,
    volColor: $('volColor').value,
    colormap: $('colormap').value,
    range: $('autoRange').checked ? null : [Number($('rangeMin').value), Number($('rangeMax').value)],
    threshold: state.isos[0]?.value,
    density: 10 ** Number($('volDensity').value),
    quality: Number($('volSteps').value),
    vscale: vscale(),
  };
}

// Switching the parameter to Clouds by hand gives it the cloud look; switching away again brings back the look
// from before (or the default colours, when Clouds came with a preset)
let styleBeforeClouds = null, parameterBefore = null;
function styleForSelection(before, after) {
  if (isCloudOption(after) && !isCloudOption(before)) {
    styleBeforeClouds = currentStyle();
    applyStyle(CLOUD_STYLE);
  } else if (isCloudOption(before) && !isCloudOption(after)) {
    applyStyle(styleBeforeClouds || {});
    styleBeforeClouds = null;
  }
}
for (const id of ['parameter', 'vcParam']) $(id).addEventListener('focus', () => { parameterBefore = $(id).value; });

// The featured presets on top, the others in a collapsed "More presets" under them
{
  const more = document.createElement('details');
  more.className = 'subsection more-presets';
  const others = PRESETS.filter((p) => !p.featured);
  more.innerHTML = `<summary title="The other presets: other servers and collections, among them a server on the maker's own machine">More presets (${others.length})</summary><div class="presets"></div>`;
  for (const p of [...PRESETS.filter((p) => p.featured), ...others]) {
    const b = document.createElement('button');
    b.innerHTML = `${p.name}<small>${p.description}</small>`;
    b.title = 'Shows this view: opens its collection, loads the data and sets how it is drawn and where you look from';
    b.addEventListener('click', () => applyPreset(p));
    (p.featured ? $('presetList') : more.lastElementChild).append(b);
  }
  if (others.length) $('presetList').append(more);
}
$('load').addEventListener('click', () => loadData()); // from the caches when there
$('cancel').addEventListener('click', () => { stopAnimation(); state.abort?.abort(); });
// Reads the collection in the URL field when it is not the loaded one, keeping the current choices where possible.
// The URL field takes an EDR endpoint (…/edr) or a collection URL (…/edr/collections/{id}). An endpoint lists
// its collections that have at least two levels and a cube query, and opens the current one if it is among
// them, otherwise the first. Any opened collection lists its neighbours, so you can switch between them.
const COLLECTION_URL = /^(.*)\/collections\/([^/?#]+)\/?$/;
const collectionLists = new Map(); // endpoint → promise of [{ id, url, label }]

function listCollections(endpoint) {
  if (!collectionLists.has(endpoint)) {
    const promise = fetchJSON(`${endpoint}/collections`, { retries: 1 }).then((json) => (json.collections || [])
      .filter((c) => (c.extent?.vertical?.values?.length ?? 0) >= 2 && (!c.data_queries || c.data_queries.cube))
      .map((c) => {
        const v = verticalOf(c);
        const range = v.values.length ? ` (${v.values.at(-1) === v.values[0] ? v.values[0] : `${Math.min(...v.values)}–${Math.max(...v.values)}`}${v.unit ? ` ${v.unit}` : ''})` : '';
        return { id: c.id, url: `${endpoint}/collections/${encodeURIComponent(c.id)}`, label: `${c.title && c.title !== c.id ? `${c.title} – ` : ''}${c.id}: ${v.values.length} ${v.label}${range}` };
      })
      .sort((a, b) => a.id.localeCompare(b.id)));
    promise.catch(() => collectionLists.delete(endpoint)); // try again next time
    collectionLists.set(endpoint, promise);
  }
  return collectionLists.get(endpoint);
}

function fillCollectionList(items, selectedUrl) {
  const sel = $('collectionList');
  sel.innerHTML = '';
  for (const item of items) sel.append(option(item.url, item.label));
  if (selectedUrl && !items.some((i) => i.url === selectedUrl)) sel.prepend(option(selectedUrl, `${selectedUrl.split('/').pop()} (not in the list)`));
  if (selectedUrl) sel.value = selectedUrl;
  $('collectionListWrap').hidden = sel.options.length === 0;
  $('collectionListCount').textContent = `${items.length} with levels`;
}

// Shows the neighbours of an opened collection in the list (in the background; failures only hide the list)
async function showCollectionNeighbours(collectionUrl) {
  const m = COLLECTION_URL.exec(collectionUrl);
  if (!m) return;
  try {
    const items = await listCollections(m[1]);
    if (state.collectionUrl === collectionUrl) fillCollectionList(items, collectionUrl);
  } catch (e) {
    console.warn('Could not list the collections of', m[1], e);
  }
}

async function openCollection({ loadAfter = false } = {}) {
  hideError();
  const text = $('collectionUrl').value.trim().replace(/\/+$/, '');
  if (!text) {
    setStatus('Enter an EDR endpoint or collection URL', true);
    return;
  }
  if (COLLECTION_URL.test(text)) {
    await openCollectionUrl(text, { loadAfter });
    return;
  }
  // An endpoint: list its collections with levels
  const endpoint = text.replace(/\/collections$/, '');
  setStatus(`Listing the collections of ${endpoint}…`);
  let items;
  try {
    items = await listCollections(endpoint);
  } catch (e) {
    console.error(e);
    setStatus(`Could not list the collections of ${endpoint}. ${e.message}`, true, { retry: () => openCollection({ loadAfter }) });
    return;
  }
  if (!items.length) {
    setStatus(`${endpoint} has no collections with levels`, true);
    return;
  }
  const choice = items.find((i) => i.url === state.collectionUrl) || items[0];
  fillCollectionList(items, choice.url);
  setStatus(`${items.length} collections with levels at ${endpoint}`);
  await openCollectionUrl(choice.url, { loadAfter });
}

async function openCollectionUrl(url, { loadAfter = false } = {}) {
  hideError();
  const retry = () => openCollectionUrl(url, { loadAfter });
  try {
    if (url !== state.collectionUrl) {
      // Enter followed by leaving the field must not read the collection twice
      if (state.openingCollection?.url !== url) {
        const prefer = { parameter: $('parameter').value, datetime: $('datetime').value, crs: $('gridCrs').value || undefined };
        state.openingCollection = { url, promise: loadCollection(url, prefer) };
      }
      const opening = state.openingCollection;
      const loader = startLoader({ phase: 'metadata' });
      try {
        await opening.promise;
      } finally {
        loader.stop();
        if (state.openingCollection === opening) state.openingCollection = null;
      }
      setStatus('Collection loaded');
    }
    if (loadAfter) await loadData({ retry });
  } catch (e) {
    console.error(e);
    setStatus(`Could not open ${url}. ${e.message}. ${state.collectionUrl ? `Still showing ${state.collectionUrl}` : 'Nothing is shown'}`, true, { retry });
  }
}
$('collectionList').addEventListener('change', () => openCollectionUrl($('collectionList').value, { loadAfter: true }));
$('openCollection').addEventListener('click', () => openCollection({ loadAfter: true }));
$('collectionUrl').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault(); // a URL has no line breaks
  openCollection({ loadAfter: true });
});
$('collectionUrl').addEventListener('change', () => openCollection());
$('instance').addEventListener('change', () => updateDatetimes());
$('vmode').addEventListener('change', async () => {
  const g = state.grid, vmode = $('vmode').value;
  if (!g) return;
  if (vmode === 'heights') {
    // No other data: only the heights of the levels, loaded once
    try { await ensureLevelHeights(); } catch { return; }
    if (state.grid !== g || $('vmode').value !== vmode) return;
    const levelKm = levelHeightsOf(state.collectionUrl, g.levels);
    if (!levelKm) {
      setStatus(levelHeightsNote ? levelHeightsNote.slice(2) : 'Levels evenly spaced: the heights of these levels are not known', true);
      return;
    }
    Object.assign(g, { vmode, levelKm });
  } else if (vmode === 'level' || g.data[g.pressureParam]) {
    g.vmode = vmode;
  } else {
    setStatus(`Pressure altitude needs ${pressureParamOf(state.collection)} — press Load`);
    return;
  }
  rebuildAll();
  fitCamera();
});

$('isoOpacity').addEventListener('input', () => {
  const o = Number($('isoOpacity').value);
  for (const iso of state.isos) {
    if (!iso.mesh) continue;
    Object.assign(iso.mesh.material, { opacity: o, transparent: o < 1 });
    iso.mesh.material.needsUpdate = true;
    iso.prepass.visible = o < 1;
  }
});
$('renderMode').addEventListener('change', applyRenderMode);
for (const id of ['volStyle', 'volColor', 'volWidth', 'volDensity', 'volSteps']) {
  $(id).addEventListener('input', updateVolumeSettings);
}
$('cancel2').addEventListener('click', () => { stopAnimation(); state.abort?.abort(); });
$('addIso').addEventListener('click', () => {
  const g = state.grid;
  addIso(g ? +((g.min + g.max) / 2).toFixed(1) : 0);
});

for (const id of ['sliceZOn', 'sliceXOn', 'sliceYOn', 'sliceZ', 'sliceX', 'sliceY']) {
  $(id).addEventListener('input', buildSlices);
}
for (const id of ['sliceOpacity', 'contoursOn', 'contourInterval', 'colormap', 'rangeMin', 'rangeMax']) {
  $(id).addEventListener('input', updateColormap);
}
$('isoLinesOn').addEventListener('input', updateIsoLines);
$('autoRange').addEventListener('change', () => {
  const auto = $('autoRange').checked;
  $('rangeMin').disabled = $('rangeMax').disabled = auto;
  if (auto && state.grid) {
    $('rangeMin').value = Math.floor(state.grid.min);
    $('rangeMax').value = Math.ceil(state.grid.max);
    updateColormap();
  }
});
$('vscale').addEventListener('input', applyVScale);

// Controls in the 3D view: they set the panel controls and fire the same events
$('vcParam').addEventListener('change', () => {
  const chosen = $('vcParam').value; // read first: the new look syncs the view bar to the parameter shown
  styleForSelection(parameterBefore, chosen);
  parameterBefore = $('parameter').value = $('vcParam').value = chosen;
  loadData();
});
$('parameter').addEventListener('change', () => {
  const chosen = $('parameter').value;
  styleForSelection(parameterBefore, chosen);
  parameterBefore = chosen;
  syncViewControls();
});
const showTime = (value) => {
  if (!value) return;
  $('datetime').value = value;
  $('vcTime').value = value;
  syncViewControls();
  return loadData();
};
$('vcTime').addEventListener('change', () => showTime($('vcTime').value));
$('vcTimePrev').addEventListener('click', () => showTime($('vcTime').options[$('vcTime').selectedIndex - 1]?.value));
$('vcTimeNext').addEventListener('click', () => showTime($('vcTime').options[$('vcTime').selectedIndex + 1]?.value));
$('datetime').addEventListener('change', syncViewControls);
$('vcStream').addEventListener('change', buildStreamlines);
// Another critical relative humidity: the cloud fraction of the shown time again (the others follow when shown),
// at most once per drawn frame while dragging
let cloudRhQueued = false;
$('vcCloudRh').addEventListener('input', () => {
  $('vcCloudRhOut').textContent = `${cloudRhCritical()}%`;
  if (cloudRhQueued || !state.grid?.cloud) return;
  cloudRhQueued = true;
  requestAnimationFrame(() => {
    cloudRhQueued = false;
    if (state.grid?.cloud) showGrid(state.grid);
  });
});
for (const id of ['renderMode', 'volStyle', 'volWidth']) $(id).addEventListener('input', scheduleStreamlines);
$('vcRender').addEventListener('change', () => {
  const v = $('vcRender').value;
  if (v === 'iso') {
    $('renderMode').value = 'iso';
  } else {
    $('renderMode').value = 'volume';
    $('volStyle').value = v.slice(4);
  }
  applyRenderMode();
  updateVolumeSettings();
  syncViewControls();
});
$('renderMode').addEventListener('change', syncViewControls);
$('volStyle').addEventListener('input', syncViewControls);
$('vcPlay').addEventListener('click', () => (anim.playing ? stopAnimation() : startAnimation()));
// Tape deck: ⏹ ends the animation at the first time
// ⏹ goes back to the first time of the animation loop (of the run, without a loop)
function firstTime() {
  const l = anim.loop, opts = $('vcTime').options;
  return (l && l.instance === $('instance').value && l.count === opts.length ? opts[l.start] : opts[0])?.value;
}
$('vcStop').addEventListener('click', async () => {
  const playing = anim.playing;
  await showTime(firstTime());
  if (playing) setStatus('Animation stopped, back at the first time of the loop');
});
// A time back and a time on, beside ▶ and ⏹: while the animation does not play (it steps by itself then), and not
// beyond the first and the last time of the run
function updateStepButtons() {
  const t = $('vcTime'), i = t.selectedIndex;
  $('vcStepBack').disabled = anim.playing || i <= 0;
  $('vcStepOn').disabled = anim.playing || i < 0 || i >= t.options.length - 1;
}
$('vcStepBack').addEventListener('click', () => showTime($('vcTime').options[$('vcTime').selectedIndex - 1]?.value));
$('vcStepOn').addEventListener('click', () => showTime($('vcTime').options[$('vcTime').selectedIndex + 1]?.value));
// Now: the time of the run nearest to the present (its first or last time when the run does not hold the present)
function nowTime() {
  const { ms, iso } = timelineTimes(), now = Date.now();
  let best = 0;
  for (let k = 1; k < ms.length; k++) if (Math.abs(ms[k] - now) < Math.abs(ms[best] - now)) best = k;
  return iso[best];
}
$('vcNow').addEventListener('click', async () => {
  const value = nowTime();
  if (!value) return;
  const { ms } = timelineTimes(), now = Date.now();
  const outside = now < Math.min(...ms) ? 'starts after the present: showing its first time' : now > Math.max(...ms) ? 'ended before the present: showing its last time' : '';
  if ((await showTime(value)) && outside) setStatus(`This run ${outside}`);
});
$('vcSteps').addEventListener('change', () => updateLoadBlocks());
const setThreshold = (value) => {
  const iso = state.isos[0];
  if (!iso || !Number.isFinite(value)) return;
  iso.el.num.value = value;
  iso.el.num.dispatchEvent(new Event('input')); // same path as typing in the panel: rebuilds surface, lines and volume
};
$('vcThreshold').addEventListener('input', () => {
  $('vcThresholdNum').value = $('vcThreshold').value;
  setThreshold(Number($('vcThreshold').value));
});
$('vcThresholdNum').addEventListener('input', () => {
  $('vcThreshold').value = $('vcThresholdNum').value;
  setThreshold(Number($('vcThresholdNum').value));
});
$('vcDensity').addEventListener('input', () => {
  $('volDensity').value = $('vcDensity').value;
  updateVolumeSettings();
  syncViewControls();
});
$('volDensity').addEventListener('input', syncViewControls);
$('vcVscale').addEventListener('input', () => {
  $('vscale').value = $('vcVscale').value;
  $('vcVscale').blur(); // the keys work right away (a focused field would take them)
  applyVScale();
});
$('bordersOn').addEventListener('change', () => (mapGroup.visible = $('bordersOn').checked));
// The plain ground colour (base map Plain ground) on a map material, with the map brightness; shade: darker parts
function plainGround(mat, shade) {
  mat.userData.plain = shade;
  groundColour(mat, (c) => c.set(PLAIN_GROUND).multiplyScalar(Number($('mapBrightness').value) * shade));
  requestRender();
}
$('baseLayer').addEventListener('change', () => { buildGround(); buildEarth(); });
$('earthOn').addEventListener('change', buildEarth);
$('mapBrightness').addEventListener('input', () => {
  const mat = groundGroup.children[0]?.material;
  if (mat?.map) groundColour(mat, (c) => c.setScalar(Number($('mapBrightness').value)));
  const earthMat = earthGroup.children[0]?.material;
  for (const m of [mat, earthMat]) if (m?.userData.plain) plainGround(m, m.userData.plain);
  if (earthMat?.map) groundColour(earthMat, (c) => c.setScalar(Number($('mapBrightness').value) * EARTH_BRIGHTNESS));
});
$('gridOn').addEventListener('change', buildGridCells);
$('skyOn').addEventListener('change', () => (skyGroup.visible = celestialGroup.visible = $('skyOn').checked));
$('sunOn').addEventListener('change', updateSun);
// The × in the corner of the minimap: the same as unticking Minimap and HUD
$('minimapClose').addEventListener('click', () => {
  $('minimapOn').checked = false;
  requestRender();
});
// Smooth: remembered in this browser (how fast the graphics card is does not change with the preset)
try { if (localStorage.getItem('smooth') === '1') $('smoothOn').checked = true; } catch { /* default: off */ }
$('smoothOn').addEventListener('change', () => {
  try { localStorage.setItem('smooth', $('smoothOn').checked ? '1' : '0'); } catch { /* not remembered */ }
  Object.assign(smooth, { scale: 1, last: 0, ms: 0, frames: 0, calm: 0 });
  requestRender();
});
// Realistic light needs the sun, and shows in the sky: both come on with it
$('realLightOn').addEventListener('change', () => {
  if ($('realLightOn').checked) {
    if (!$('skyOn').checked) { $('skyOn').checked = true; $('skyOn').dispatchEvent(new Event('change')); }
    if (!$('sunOn').checked) { $('sunOn').checked = true; updateSun(); }
  }
  requestRender();
});
// Local cache: the limit is remembered in this browser
try { const v = localStorage.getItem('localCache'); if (v != null && [...$('localCache').options].some((o) => o.value === v)) $('localCache').value = v; } catch { /* default */ }
$('localCache').addEventListener('change', async () => {
  try { localStorage.setItem('localCache', $('localCache').value); } catch { /* not remembered */ }
  // Off keeps what is stored (Clear removes it); a lower limit drops the oldest times right away
  if (localCacheLimit() > 0) try { await evictFrames(await storeLimit(localCacheLimit())); } catch { /* not available */ }
  updateLocalCacheInfo(0);
});
// Clear: the local cache and the times in memory, so Load gets them from the server again (the shown time stays
// on screen)
$('clearCache').addEventListener('click', async () => {
  try { await clearFrames(); } catch (e) { console.warn('Could not clear the local cache', e); }
  frameCache.clear();
  frameCacheBytes = 0;
  updateLocalCacheInfo(0);
  setStatus('Cache cleared: times are loaded from the server again');
});
updateLocalCacheInfo(0);

// Background loading (Data → Load the other times in the background): while not animating, the other times of the
// run are loaded one at a time, forward from the shown time and then from the start, skipping those in memory or
// in the local cache. It waits while animating (that loads ahead itself), while times touched on the time line or
// a load from the panel are loading, and while the tab is hidden. Each time is loaded at most once per session,
// so a full memory (oldest times dropped) does not make it load them over and over. A load is never cancelled:
// the animation or the panel may be waiting for the same time.
const bgLoaded = new Set(); // request keys loaded in the background
let bgBusy = false;
function backgroundLoadTick() {
  if (bgBusy || !$('bgLoad').checked || anim.playing || document.hidden || !state.grid) return;
  if (framesLoading.size || scrubQueue.length || state.abort) return; // something else is loading
  const { iso } = timelineTimes();
  if (iso.length < 2) return;
  let keys;
  try { keys = timelineKeys(iso); } catch { return; }
  const start = Math.max(0, iso.indexOf(state.grid.datetime));
  for (let k = 1; k < iso.length; k++) {
    const n = (start + k) % iso.length, key = keys[n];
    if (bgLoaded.has(key) || frameCache.has(key) || storedKeys.has(key)) continue;
    bgLoaded.add(key);
    bgBusy = true;
    fetchFrame(buildRequest(iso[n]))
      .catch((e) => { if (e.name !== 'AbortError') console.warn('Background load of', iso[n], 'failed:', e.message); })
      .finally(() => { bgBusy = false; });
    return;
  }
}
setInterval(backgroundLoadTick, 1000);
// Off after every page load (not remembered): it can load a lot of data
$('bgLoad').checked = false;
try { localStorage.removeItem('bgLoad'); } catch { /* nothing stored */ }

// Move (view bar): orbiting with the mouse, flying with the keys, walking or flying around, one at a time. The keys
// and the mouse still change it by themselves (a flight key flies, the mouse orbits again), and it follows.
const moveMode = () => (walk.active ? 'walk' : tour.active ? (tour.plane ? (tour.ship ? 'tour-ship' : tour.slow ? 'tour-plane-slow' : 'tour-plane') : tour.still ? 'tour-still' : tour.slow ? 'tour-slow' : 'tour') : flight.active ? 'fly' : look.active ? 'look' : 'orbit');
let hintMode = '';
function syncMoveMode() {
  const sel = $('vcMode'), mode = moveMode();
  if (sel !== document.activeElement && sel.value !== mode) sel.value = mode;
  if (mode !== hintMode) { // the key help goes with it
    hintMode = mode;
    showKeysHint();
  }
}
$('vcMode').addEventListener('change', () => {
  const mode = $('vcMode').value;
  $('vcMode').blur(); // the keys work right away (a focused field would take them)
  if (mode === 'walk') startWalk(); // ends flying around and flying itself
  else if (mode === 'tour-plane' || mode === 'tour-plane-slow' || mode === 'tour-ship') {
    const ship = mode === 'tour-ship', same = tour.plane && tour.ship === ship;
    tour.ship = ship;
    tour.slow = mode === 'tour-plane-slow';
    tour.still = false;
    // Already flying as that: only the pace changes. From the plane to the space ship or back: onto its course from
    // where you are, as from any other view
    if (!same) startTour(true);
    // As a space ship: the minimap and the compass come with it, they show where you are from far up
    if (ship && tour.active) {
      $('minimapOn').checked = true;
      minimap.key = '';
    }
  }
  else if (mode === 'tour' || mode === 'tour-slow' || mode === 'tour-still') {
    tour.slow = mode === 'tour-slow';
    tour.still = mode === 'tour-still';
    // Ends walking and flying. Already flying around: only the pace changes; to the view from space: from the start,
    // so the camera goes to where all of the data is in view again
    if (!tour.active || tour.plane || tour.still) startTour();
    requestRender();
  }
  else {
    if (mode !== 'fly') mouseMode = mode; // 'orbit' or 'look': what the mouse does from now on, also after flying or walking
    stopWalk();
    stopTour();
    if (mode === 'fly') startFlight();
    else {
      endFlight();
      if (mode === 'look') startLook(); else leaveLook();
    }
  }
  syncMoveMode(); // also when it could not start (no data yet)
  requestRender();
});
$('vcWalkSpeed').addEventListener('change', () => $('vcWalkSpeed').blur());
$('vcWalkVisibility').addEventListener('change', () => {
  $('vcWalkVisibility').blur();
  fog.told = ''; // says again when the model has no visibility
  requestRender(); // the haze follows in updateHaze
});
// Another eye height: rises or sinks to it (see walkStep)
$('vcWalkHeight').addEventListener('change', () => {
  $('vcWalkHeight').blur();
  walk.falling = walk.active;
  requestRender();
});

$('globeOn').addEventListener('change', () => {
  if (!state.grid) return;
  if ($('globeOn').checked && !globeFits()) {
    setStatus(`The globe is not available on a ${state.grid.proj.name} grid: the view stays flat. Choose EPSG:4326 under Grid and load again for the globe.`);
  }
  // The same place, height and direction in the other projection, walking, flying or orbiting
  const pose = state.geo ? flatPose() : null, wasGlobe = !!globe;
  rebuildAll();
  if (!pose || !!globe === wasGlobe) return;
  applyFlatPose(pose);
  requestRender();
});

// The camera's place and direction as they are in the flat scene (x, y over the map, z up), whatever the projection:
// on the globe the place from where it is on the Earth, the direction from the local axes there
const poseTmp = { m: new THREE.Matrix4(), ex: new THREE.Vector3(), ey: new THREE.Vector3(), up: new THREE.Vector3() };
// The turn from the flat scene's axes to the directions of x, y and up at a scene point (none in the flat scene)
function localAxes(p, out = new THREE.Quaternion()) {
  if (!globe) return out.identity();
  const { m, ex, ey, up } = poseTmp;
  const u = globe.unplace(p.x, p.y, p.z);
  const a = globe.place(u.x, u.y, u.height), b = globe.place(u.x + 1, u.y, u.height);
  upAt(p, up);
  ex.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  ex.addScaledVector(up, -ex.dot(up)).normalize();
  ey.crossVectors(up, ex);
  return out.setFromRotationMatrix(m.makeBasis(ex, ey, up));
}
function flatPose() {
  const toFlat = (p) => {
    if (!globe) return p.clone();
    const u = globe.unplace(p.x, p.y, p.z);
    return new THREE.Vector3(u.x, u.y, u.height * globe.vscale);
  };
  const back = localAxes(camera.position).invert();
  return {
    position: toFlat(camera.position), target: toFlat(controls.target),
    quaternion: camera.quaternion.clone().premultiply(back), heading: walk.fwd.clone().applyQuaternion(back),
  };
}
function applyFlatPose(pose) {
  const fromFlat = (v, out) => (globe ? out.fromArray(globe.place(v.x, v.y, v.z / globe.vscale)) : out.copy(v));
  fromFlat(pose.position, camera.position);
  fromFlat(pose.target, controls.target);
  const axes = localAxes(camera.position);
  camera.quaternion.copy(pose.quaternion).premultiply(axes);
  walk.fwd.copy(pose.heading).applyQuaternion(axes);
  if (walk.active) levelHeading();
  if (flight.active) flight.q.copy(camera.quaternion);
  setOrbitUp(globe && earthCentred() ? northAxis() : SCENE_Z);
  if (!globe) {
    // The flat view's clip planes, as fitCamera sets them (on the globe they follow the camera, see fitClipPlanes)
    const { ext, zmin, zmax } = state.geo, d = Math.max(ext, (zmax - zmin) * vscale()) * 1.5;
    fitNear = d / 500;
    camera.far = d * 20;
    camera.updateProjectionMatrix();
  }
  if (layersLifted) walkLayers(true);
  if (look.active) startLook(); // from the camera as it is now
}

// ---------------------------------------------------------------- extra layers
// Other parameters drawn in the same view as the main one (Extra layers in the panel): each as a volume filled
// above or below a value with its own colour map and density, or as an isosurface in its own colour. E.g. the wind
// speed above 80 kt in turbo colours, the jet stream, over the clouds in greys. A layer's parameter is any of the
// collection (loaded along with the main one: see buildRequest) or a derived one of the loaded data.
// A volume layer has its own material, textures and box, like the main volume (see buildVolume), and shares with it
// what is the same for all: the grid, the camera, the haze, the globe and the blend between two times, so its
// in-between frames come along (as plain blends). Which of the volumes is drawn first is by which is further from
// the camera's height (see orderVolumes): they are drawn one after the other, not through each other.
const layerGroup = new THREE.Group();
dataGroup.add(layerGroup);
const LAYER_SHARED_UNIFORMS = ['blend', 'steps', 'lightDir', 'sunScene', 'lightKm', 'nightLight', 'texSize', 'gBoxMin', 'gBoxSize', 'gFx', 'gFy', 'gUp', 'gR', 'gVscale',
  'gGrid0', 'gK', 'gFlat0', 'gFlatSize', 'gRotated', 'gPole', 'gStereo', 'fogFade', 'fogEye', 'fogUp', 'fogStretch', 'fogTop',
  'fogEyeH', 'fogGround', 'localToWorld'];
const LAYER_COLORS = ['#ff5a4d', '#4dd2ff', '#b6ff4d', '#ffd24d'];
const LAYER_DERIVED = { [CLOUD_PARAM]: ['cloud fraction (derived)', '%'], [CLOUD_RH_PARAM]: ['relative humidity (derived)', '%'] };
const layerIsVolume = (layer) => layer.type !== 'iso';
const layerUnit = (param) => LAYER_DERIVED[param]?.[1] ?? paramUnit(param);

function addLayer(settings = {}) {
  // It starts with a parameter that is loaded already and not the one shown, if there is one: nothing is loaded
  // until you choose another
  const names = Object.keys(state.collection?.parameter_names || {});
  const loaded = names.filter((id) => state.grid?.data[id] && id !== state.grid.param && !state.layers.some((l) => l.param === id));
  const layer = {
    param: settings.param ?? loaded[0] ?? names[0] ?? '', type: settings.type ?? 'vol-0',
    value: settings.value ?? null, colormap: settings.colormap ?? 'turbo', color: settings.color ?? LAYER_COLORS[state.layers.length % LAYER_COLORS.length],
    density: settings.density ?? 1, material: null, mesh: null, tex: null, tex2: null, nextGrid: null, geo: null, iso: null, isoFor: null,
  };
  const row = document.createElement('div');
  row.className = 'layer-row';
  row.innerHTML = `
    <select class="l-param" title="The parameter of this layer"></select>
    <select class="l-type" title="How it is drawn">
      <option value="vol-0">Volume – fill above</option>
      <option value="vol-1">Volume – fill below</option>
      <option value="iso">Isosurface</option>
    </select>
    <div class="l-line">
      <input class="l-value" type="number" step="any" title="The value it is filled above or below, or of the isosurface">
      <span class="l-unit muted"></span>
      <select class="l-cmap" title="Colour map, stretched over the values that are filled"></select>
      <input class="l-color" type="color" title="Colour of the isosurface">
      <input class="l-density" type="range" min="-1.3" max="1.3" step="0.01" title="Density of the volume">
      <button class="icon l-remove" title="Remove this layer">×</button>
    </div>
    <div class="l-info"></div>`;
  const el = Object.fromEntries(['param', 'type', 'value', 'unit', 'cmap', 'color', 'density', 'remove', 'info'].map((k) => [k, row.querySelector(`.l-${k}`)]));
  layer.el = el;
  for (const name of COLORMAP_NAMES) el.cmap.append(option(name, name));
  el.type.value = layer.type;
  el.cmap.value = layer.colormap;
  el.color.value = layer.color;
  el.density.value = Math.log10(layer.density);
  el.param.addEventListener('change', () => {
    layer.param = el.param.value;
    layer.value = null; // a value that suits the new parameter, once it is there
    // Loaded with the others when it is not there yet (from the caches when it was before)
    if (state.grid?.data[layer.param]) { buildLayers(); requestRender(); } else loadData();
  });
  el.type.addEventListener('change', () => { layer.type = el.type.value; buildLayers(); requestRender(); });
  let valueTimer = 0;
  el.value.addEventListener('input', () => {
    if (!Number.isFinite(el.value.valueAsNumber)) return;
    layer.value = el.value.valueAsNumber;
    if (layerIsVolume(layer)) { setLayerUniforms(layer); requestRender(); return; }
    clearTimeout(valueTimer); // an isosurface is computed on the main thread: once the typing stops
    valueTimer = setTimeout(() => { buildLayers(); requestRender(); }, 200);
  });
  el.cmap.addEventListener('change', () => { layer.colormap = el.cmap.value; setLayerUniforms(layer); requestRender(); });
  el.color.addEventListener('input', () => { layer.color = el.color.value; layer.iso?.material.color.set(layer.color); requestRender(); });
  el.density.addEventListener('input', () => { layer.density = 10 ** Number(el.density.value); setLayerUniforms(layer); requestRender(); });
  el.remove.addEventListener('click', () => {
    disposeLayer(layer);
    row.remove();
    state.layers.splice(state.layers.indexOf(layer), 1);
    requestRender();
  });
  $('layerList').append(row);
  state.layers.push(layer);
  fillLayerParams();
  buildLayers();
  requestRender();
  return layer;
}

// The parameters a layer can be of: those of the collection, and the derived ones of the loaded data
function fillLayerParams() {
  const names = state.collection?.parameter_names || {};
  const choices = [
    ...Object.entries(names).map(([id, p]) => [id, `${p.label || id}${paramUnit(id) ? ` [${paramUnit(id)}]` : ''}`]),
    ...Object.entries(LAYER_DERIVED).filter(([id]) => state.grid?.data[id]).map(([id, [label, unit]]) => [id, `${label} [${unit}]`]),
  ];
  for (const layer of state.layers) {
    const sel = layer.el.param;
    if (sel === document.activeElement) continue;
    sel.innerHTML = '';
    for (const [id, text] of choices) sel.append(option(id, text));
    if (!choices.some(([id]) => id === layer.param)) sel.append(option(layer.param, `${layer.param} (not in this collection)`));
    sel.value = layer.param;
  }
}

function disposeLayerVolume(layer) {
  if (layer.mesh) {
    layerGroup.remove(layer.mesh);
    layer.mesh.geometry.dispose();
  }
  layer.tex?.dispose();
  layer.tex2?.dispose();
  layer.mesh = layer.tex = layer.tex2 = layer.nextGrid = layer.geo = null;
}
function disposeLayerIso(layer) {
  if (!layer.iso) return;
  layerGroup.remove(layer.iso);
  layer.iso.geometry.dispose();
  layer.iso.material.dispose();
  layer.iso = layer.isoFor = null;
}
function disposeLayer(layer) {
  disposeLayerVolume(layer);
  disposeLayerIso(layer);
  layer.material?.uniforms.cmap.value.dispose();
  layer.material?.dispose();
  layer.material = null;
}

// Lowest and highest value of a field of the shown grid (kept with the grid)
function fieldRange(g, param) {
  const kept = (g.ranges ??= {})[param];
  if (kept?.of === g.data[param]) return kept.range;
  let lo = Infinity, hi = -Infinity;
  for (const v of g.data[param]) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const range = lo <= hi ? [lo, hi] : [0, 1];
  g.ranges[param] = { of: g.data[param], range };
  return range;
}

// The settings of a volume layer in its shader: filled above or below its value, coloured over what is filled
function setLayerUniforms(layer) {
  const u = layer.material?.uniforms;
  if (!u || !state.grid?.data[layer.param] || layer.value == null) return;
  const [lo, hi] = fieldRange(state.grid, layer.param), below = layer.type === 'vol-1';
  u.style.value = below ? 1 : 0;
  u.isoCount.value = 1;
  u.isoValues.value[0] = layer.value;
  u.width.value = Number($('volWidth').value);
  u.density.value = layer.density;
  u.useCmap.value = 1;
  u.cmin.value = below ? lo : layer.value;
  u.cmax.value = below ? layer.value : hi;
  if (u.cmap.value.userData.name !== layer.colormap) {
    u.cmap.value.dispose();
    u.cmap.value = makeColormapTexture(layer.colormap);
    u.cmap.value.userData.name = layer.colormap;
  }
}

// All layers for the shown grid: called with every shown time (rebuildAll) and when a layer changes
function buildLayers() {
  const g = state.grid;
  fillLayerParams();
  for (const layer of state.layers) {
    const { el } = layer, field = g?.data[layer.param], volume = layerIsVolume(layer);
    el.cmap.hidden = el.density.hidden = !volume;
    el.color.hidden = volume;
    el.unit.textContent = layerUnit(layer.param);
    if (!field || g.nz < 2) {
      disposeLayerVolume(layer);
      disposeLayerIso(layer);
      el.info.textContent = !g ? '' : field ? 'need ≥ 2 levels' : state.collection?.parameter_names?.[layer.param] ? 'not loaded yet: press Load' : 'not in the loaded data';
      continue;
    }
    const [lo, hi] = fieldRange(g, layer.param);
    if (layer.value == null) {
      // A value that shows something: well into the upper half of what there is
      layer.value = Number((lo + 0.6 * (hi - lo)).toPrecision(2));
      if (el.value !== document.activeElement) el.value.value = layer.value;
    } else if (el.value !== document.activeElement && el.value.valueAsNumber !== layer.value) el.value.value = layer.value;
    el.info.textContent = `range ${fmt(lo)} … ${fmt(hi)} ${layerUnit(layer.param)}`;
    if (volume) {
      disposeLayerIso(layer);
      buildLayerVolume(layer, g, field);
    } else {
      disposeLayerVolume(layer);
      buildLayerIso(layer, g, field);
    }
  }
}

function buildLayerVolume(layer, g, field) {
  if (!layer.material) {
    layer.material = createVolumeMaterial({
      cmap: { value: makeColormapTexture(layer.colormap) }, vmin: { value: 0 }, vmax: { value: 1 },
      isoValues: { value: [0, 0, 0, 0] }, isoColors: { value: [0, 1, 2, 3].map(() => new THREE.Vector3(1, 1, 1)) },
    });
    layer.material.uniforms.cmap.value.userData.name = layer.colormap;
    for (const name of LAYER_SHARED_UNIFORMS) layer.material.uniforms[name] = volumeUniforms[name];
  }
  const u = layer.material.uniforms, same = layer.geo === state.geo;
  if (same && layer.tex2 && layer.nextGrid === g) {
    // The next time was already there for the in-between frames: the textures swap roles
    [layer.tex, layer.tex2] = [layer.tex2, layer.tex];
  } else {
    const { pz, zmin, zmax } = state.geo;
    const byHeight = placedByHeight(g);
    const vol = resampleVolume(field, g.nx, g.ny, g.nz, pz, zmin, zmax, !byHeight, same ? layer.tex?.image.data : null);
    if (layer.tex && vol.data === layer.tex.image.data) layer.tex.needsUpdate = true;
    else {
      layer.tex?.dispose();
      layer.tex = createVolumeTexture(vol, g.nx, g.ny);
    }
    volumeUniforms.texSize.value.set(g.nx, g.ny, vol.depth); // as the main volume's (also when that is not drawn)
  }
  layer.nextGrid = null;
  layer.geo = state.geo;
  u.vol.value = layer.tex;
  u.vol2.value = layer.tex2 ?? layer.tex;
  if (!layer.mesh) {
    layer.mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), layer.material);
    layer.mesh.renderOrder = 10;
    layerGroup.add(layer.mesh);
  }
  placeVolumeMesh(layer.mesh, g);
  setLayerUniforms(layer);
}

// The next time of the volume layers, for the in-between frames of the main volume (see prepareVolumeBlend): the
// blend between the two is shared. A layer whose parameter the next time lacks blends with itself.
function prepareLayersBlend(next) {
  const { pz, zmin, zmax } = state.geo;
  const byHeight = placedByHeight(next);
  for (const layer of state.layers) {
    if (!layer.mesh || !layer.tex) continue;
    const field = next.data[layer.param], u = layer.material.uniforms;
    u.vol2.value = layer.tex;
    layer.nextGrid = null;
    if (!field) continue;
    const vol = resampleVolume(field, next.nx, next.ny, next.nz, pz, zmin, zmax, !byHeight, layer.tex2?.image.data);
    if (vol.depth !== layer.tex.image.depth) continue;
    if (layer.tex2 && vol.data === layer.tex2.image.data) layer.tex2.needsUpdate = true;
    else {
      layer.tex2?.dispose();
      layer.tex2 = createVolumeTexture(vol, next.nx, next.ny);
    }
    u.vol2.value = layer.tex2;
    layer.nextGrid = next;
  }
}

// An isosurface layer: computed here (not in the worker, which holds the main parameter), when its grid, value or
// parameter changed
function buildLayerIso(layer, g, field) {
  const key = `${(g.uid ??= ++gridUid)}:${layer.param}:${layer.value}:${g.vmode}:${globe ? globe.vscale : 'flat'}`;
  if (layer.iso && layer.isoFor === key && layer.geo === state.geo) return;
  disposeLayerIso(layer);
  layer.geo = state.geo;
  layer.isoFor = key;
  const { px, py, pz } = state.geo, t0 = performance.now();
  let r;
  try {
    r = marchingCubes(field, g.nx, g.ny, g.nz, layer.value, px, py, pz);
  } catch (e) {
    console.error(e);
    layer.el.info.textContent = `isosurface failed: ${e.message}`;
    return;
  }
  const tris = r.indices.length / 3;
  layer.el.info.textContent += tris ? ` · ${tris.toLocaleString()} triangles · ${(performance.now() - t0).toFixed(0)} ms` : ' · value not crossed';
  if (!tris) return;
  if (globe) {
    // Normals first: they are turned at the flat position of their vertex
    const P = r.positions, N = r.normals, out = [];
    for (let n = 0; n < P.length; n += 3) {
      globe.mapNormal(P[n], P[n + 1], P[n + 2], N[n], N[n + 1], N[n + 2], out);
      N[n] = out[0]; N[n + 1] = out[1]; N[n + 2] = out[2];
    }
    placeAll(P);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(r.positions, 3));
  geom.setIndex(new THREE.BufferAttribute(r.indices, 1));
  geom.setAttribute('normal', new THREE.BufferAttribute(r.normals, 3));
  const opacity = Number($('isoOpacity').value);
  layer.iso = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({
    color: layer.color, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide, transparent: opacity < 1, opacity,
  }));
  layerGroup.add(layer.iso);
}

// Per drawn frame: the camera in every volume layer's box, and which volume is drawn first. They are drawn one
// after the other, so the one further from the camera goes first: by the height where each has most to show
// against the camera's (the jet stream is behind the clouds from the ground, and in front of them from above).
function volumeHeight(g, param, value, below) {
  const kept = (g.heights ??= {})[`${param}:${value}:${below}`];
  if (kept?.geo === state.geo) return kept.z;
  const field = g.data[param], { pz } = state.geo, step = Math.max(1, Math.floor(field.length / 60000));
  let sum = 0, count = 0;
  for (let n = 0; n < field.length; n += step) {
    if (below ? field[n] < value : field[n] > value) { sum += pz[n]; count++; }
  }
  const z = count ? sum / count : (state.geo.zmin + state.geo.zmax) / 2;
  g.heights[`${param}:${value}:${below}`] = { geo: state.geo, z };
  return z;
}
function updateLayerCameras() {
  const g = state.grid, volumes = state.layers.filter((layer) => layer.mesh);
  if (!g || !volumes.length) return;
  for (const layer of volumes) updateVolumeCamera(layer.mesh, camera);
  // Heights in scene units as the camera's: above z = 0, or above the sphere on the globe
  const s = globe ? globe.vscale : vscale(), eye = altitudeOf(camera.position);
  const all = volumes.map((layer) => [layer.mesh, volumeHeight(g, layer.param, layer.value, layer.type === 'vol-1') * s]);
  if (state.volume && volumeGroup.visible && state.isos[0]) {
    all.push([state.volume.mesh, volumeHeight(g, g.param, state.isos[0].value, Number($('volStyle').value) === 1) * s]);
  }
  all.sort((a, b) => Math.abs(b[1] - eye) - Math.abs(a[1] - eye)); // the furthest first
  all.forEach(([mesh], n) => { mesh.renderOrder = 10 + n; });
}
$('addLayer').addEventListener('click', () => addLayer());

// Collapsible panel, remembered in this browser (storage may be unavailable, e.g. in a private window)
function setPanelHidden(hidden) {
  document.body.classList.toggle('panel-hidden', hidden);
  $('showPanel').hidden = !hidden;
  try { localStorage.setItem('panelHidden', hidden ? '1' : '0'); } catch { /* not remembered */ }
}
$('hidePanel').addEventListener('click', () => setPanelHidden(true));
$('showPanel').addEventListener('click', () => setPanelHidden(false));
try { if (localStorage.getItem('panelHidden') === '1') setPanelHidden(true); } catch { /* default: shown */ }
$('boxOn').addEventListener('change', () => (boxGroup.visible = $('boxOn').checked));
$('labelsOn').addEventListener('change', () => (labelGroup.visible = $('labelsOn').checked));
$('groundGridOn').addEventListener('change', () => requestRender()); // read by walkLayers
$('minimapOn').addEventListener('change', () => { minimap.key = ''; requestRender(); });
$('knmiOn').addEventListener('change', () => {
  placeKnmiTower();
  requestRender();
});
$('resetView').addEventListener('click', fitCamera);

// ---------------------------------------------------------------- start

$('url').value = DEFAULT_URL;
addIso(4.5, '#ff8c1a');
updateVolumeSettings();
applyRenderMode();
applyVScale();
updateColormap();
loadBorders();
loadBaseLayers();
applyPreset(PRESETS[0]); // the first preset is the start view
