# EDR 3D Viewer

Single-page WebGL (three.js) viewer for OGC API – EDR `cube` queries returning CoverageJSON.

**Live:** https://maartenplieger.github.io/3d-edr-viewer/ · **Source:** https://github.com/maartenplieger/3d-edr-viewer

![The jet stream over Europe from the KNMI HARMONIE DINI model: wind speed above 50 kt as a volume, with streamlines of the derived wind, above the base map and the earth surface](docs/screenshot.png)

Controls on the left, 3D view on the right. Isosurfaces are computed in the browser with
marching cubes; slices are coloured with a colour map and contour lines.

Built with [Vite](https://vite.dev) (Node.js 20.19 or newer):

```sh
npm install
npm run dev       # development server with live reload: http://localhost:8765
npm run build     # single-page app in dist/
npm run preview   # serve dist/ at http://localhost:8765 to check the build
```

`dist/` is a static single-page app with relative paths: copy it to any web server, at any path. Every push to
`main` builds it and publishes it on GitHub Pages (`.github/workflows/deploy.yml`; the repository needs
*Settings → Pages → Source: GitHub Actions*). three.js and
topojson-client come from npm (`package.json`); the coastline/border data and the base maps are fetched at
run time.

On startup it applies the first preset, *Jet stream – DINI (uwcw-ha-det-dini-5p5km, geoservices)*: KNMI
UWCW HARMONIE model-level wind speed for the latest run over the full model domain on its native rotated pole
grid (every 4th level from level 4, 4×4 averaged), as a volume filled above 50 kt with vertical scale ×50. To
use other data, enter an EDR
endpoint (e.g. `https://geoservices.knmi.nl/edr`) or a collection URL (`…/edr/collections/{id}`) at the top of
the **Data** panel and press Enter or *Open*. An endpoint lists all its collections with at least two levels
(and a cube query) under *Collection*, and opens the first; pick another there. A complete cube URL can still
be pasted under *Paste a cube URL* at the bottom of the panel.

## Notes

- **View bar.** The controls at the top of the view (parameter, time, threshold, density, how it is shown,
  vertical scale, streamlines, fly around) are compact, with their labels beside them; ▴ at its right end
  folds it away, leaving a small ▾ button in the same place, the top right corner of the view (remembered in this browser). The animation controls are on the time
  line at the bottom.
- **Panel.** « at the top of the panel (it stays there while the panel scrolls) hides it, so the 3D view gets the whole window; » in the top left corner of the view, beside the view bar,
  brings it back. The choice is remembered in the browser.
- **Grid cells of the data.** *Appearance → Grid cells of the data* draws the cells in use: their edges on the ground, and on the
  west and north walls a line per column and per loaded level (following the actual heights in pressure
  altitude mode). With a horizontal step these are the averaged cells, on a native grid the native cells.
- **Sun and moon.** *Appearance → Sun and moon at the shown time* puts the sun where it is at the shown time, seen from the centre
  of the data (on a rotated grid turned to grid north), from the Astronomical Almanac's low-precision formulas.
  The light on isosurfaces and the volume then comes from the sun, the sky turns blue by day with a glow around
  the sun and twilight colours when it is low, and the stars fade out. The moon (about 0.3° accurate, shown
  2.5× its real size) is lit from the sun's direction, so its phase is right. The HUD gives the sun's elevation
  and azimuth and the moon's elevation and illuminated fraction; both follow the time, also while animating.
- **Realistic light.** *Appearance → Realistic light* (with the sun; it switches the sun and the sky on) shows
  the scene in the light there really is at the shown time, as from where you are:
  - *The sky*: deep blue overhead; with the sun near the horizon a band of orange towards it, deepest at the
    horizon, pale yellow above it and the blue above that, lower and narrower as the sun sinks and gone when it is
    18° down; opposite the sun the pink band over the grey-blue shadow of the Earth; dark at night.
  - *The clouds* (the derived cloud fraction; other data keeps its colours): white in the sun and blue-grey in
    their own shade by day. The light of a low sun has come a long way through the air, which takes the blue
    out of it (40 times as much air at the horizon as straight up), so it turns orange and red. From the height
    of a cloud the horizon lies lower, so clouds are still in that light after the sun set on the ground, and
    high clouds longest. At night there is only the light of the sky, and of the moon when it is up.
  - *The ground*, the borders, the lines on the ground and the haze of a visibility get dark with the evening and
    take the colour of the light; the stars come out from when the sun is 4° down; the sun is redder the lower
    it is, and its light on the KNMI and on isosurfaces follows it. On the globe the night side of the Earth is
    darker than without it, and the clouds along the line between day and night are orange and pink.

  With the option off nothing of it is done: the sky and the clouds have a second version of their shader for
  it, used only while it is on (the first time it is switched on the shaders are built, a moment's wait), and
  the rest goes through colours and lights that were there already. With it on, the clouds cost a few
  calculations more per drawn sample, and no extra reads of the data. Presets switch it on with
  `realLight: true` (the two walking clouds presets do); presets without it switch it off.
- **Stars.** The sky has the 1630 stars of the Yale Bright Star Catalogue up to magnitude 5, where they are at the
  shown time, with their brightness and colour. *Appearance → Star names* labels the 55 best-known ones.
- **Globe.** *Appearance → Globe* wraps the scene around the Earth: every point goes to its real lon/lat on a
  sphere with the Earth's radius, at its height (times the vertical scale). The centre of the data stays on top,
  so the view starts like the flat one, only curved; zoom out to see the whole Earth. Slices, isosurfaces (with
  their normals), streamlines, borders, grid cells, labels and the box are placed on the globe; the volume's
  ray marching turns every sample back to the flat data. With *Earth surface* the whole globe gets a world base
  map (the selected layer stays on the data area), with the night side darker when the sun is on. Far above the
  Earth the sky fades to black space with stars all around: between 20 and 100 km of real height above the
  ground, whatever the vertical scale. Changing the vertical scale rebuilds the geometry.
  The volume is ray marched only where the ray is inside the shell of the data around the Earth (from its top to
  the ground), with the opacity measured in the data's own space, so even data covering the whole Earth (a thin
  shell in a big box) is sampled finely and looks as in the flat view. The steps adapt to about one texel of the
  data each (fine where the ray crosses levels or cells quickly, long where it runs along them); *Quality* sets
  the finest step allowed. The Earth's axis is drawn through the
  poles, with N and S. When the data covers a large part of the Earth (150° of longitude or 100° of latitude),
  the view is centred on the Earth itself with north up: the mouse orbits about the Earth's axis, *Fly around*
  spins around it near the equator, labels stay a readable size and the box is left out. The map under the data
  uses the selected base layer when that covers most of the data, otherwise the world layer.
- **Vector base map.** *Appearance → Base map → Land and sea (vector, Natural Earth)*, the default and the base
  map of the presets, draws land, sea, coastlines
  and country borders from the Natural Earth 1:50M vectors of the border file (`src/vectormap.js`) into a canvas
  in the grid's own coordinates (also a rotated pole grid), instead of a WMS image: no map server needed, the
  same style for the whole world, flat or on the globe. The global ECMWF preset uses it. It is drawn in a web worker
  (`src/vectorworker.js`) on a CPU canvas: drawing thousands of polygons takes seconds, and an accelerated canvas
  would be drawn in the browser's GPU process, which the WebGL view shares; the view stays responsive while the
  map is drawn (a few seconds the first time).
- **Wind with streamlines.** When a collection has both wind speed and wind direction
  (`wind_speed…` and `wind_from_direction…`), the parameter list ends with *Wind: speed + direction, with
  streamlines*. It loads both: the speed is drawn as usual, and 4000 particles with fading trails move with the
  wind on their model level (*Streamlines* in the view bar switches them off). The fastest wind crosses the area
  in about 12 s, so the speed is shown relatively, not in real time. Particles start where the volume is drawn:
  with *fill above* only above the threshold, so they trace e.g. the jet stream. The direction (where the wind
  comes from, clockwise from true north) is turned to grid north per column on a rotated pole grid. With a
  horizontal step directions are averaged as unit vectors, so 350° and 10° give 0°, not 180°. Hovering shows the
  direction too.
- **Clouds from temperature and dew point.** When a collection has both air temperature and dew point
  (`air_temperature…` and `dew_point_temperature…`, same suffix), the parameter list also offers *Clouds: cloud
  fraction from temperature + dew point*. It loads both and shows the cloud fraction in %: the relative humidity
  from the dew point (vapour pressure over water) and the temperature (saturation over water above 0 °C, over ice
  below −23 °C, mixed in between, as in the ECMWF IFS, so ice clouds show too), turned into a cloud fraction with
  the Sundqvist scheme (no cloud up to a critical relative humidity, overcast at saturation). *Cloud RH*
  in the view bar sets that critical relative humidity (50–99%, default 80%; lower gives more and thicker
  clouds). The relative humidity is computed in the cube worker after loading and averaging; the cloud fraction
  from it is cheap, so the slider takes effect at once, without loading again (other times follow when shown).
  Hovering shows the temperature, dew point and relative humidity too.
- **Movie.** *Movie → Record movie* in the panel records what the view shows from then on (flying around, the
  animation over time, your own flying) as an MP4 file, frame by frame: the app's clock goes on a frame of the
  movie at a time, and every frame is drawn with all its pixels however long that takes, and only once the data
  of the next time is loaded. So the movie is smooth where the view is not: a minute of movie is a minute of the
  view at its usual speed, at 25, 30 or 60 frames a second. *Length* is 10 s to 5 minutes (1 minute by default);
  pressing the button again stops early and saves what there is, *Cancel* saves nothing. *Size* is the view as it
  is, or the view at 720, 1080, 1440 or 2160 pixels high (as wide as the shape of the view makes it). The clock,
  the compass, the speed and height and the minimap are in the movie where they are in the view (when they are
  shown, and *With the clock, compass and minimap* is ticked); the texts and controls of the page are not.
  *Smooth* and *Faster while moving* are not used while recording. The frames are encoded as H.264 by the
  browser (WebCodecs) and written by a small MP4 writer of the app's own (`src/movie.js`, loaded when a movie is
  recorded), everything in memory until the file is saved; a browser that cannot encode H.264 says so.
- **Smooth (30 fps).** A volume costs per pixel: every pixel is a ray through the data with tens of samples, so
  a large view of the clouds can drop to a few frames a second, while the rest of the scene costs next to
  nothing. With *Appearance → Performance → Smooth (30 fps)* the volumes are drawn with fewer pixels and scaled up over the
  rest of the view: the map, the lines, the labels and the sky stay sharp, and a volume is soft, so it loses
  little. As many pixels as keep the view at 30 frames a second or more: the scale goes down quickly when frames
  take long and up again slowly, and when the view stands still it is drawn once more with all pixels. The frame
  rate counter shows the scale (*volume 45%*). A view that already reaches 30 frames a second is left as it is.
  Measured on Intel Iris Xe graphics with a view of 2220×1297 pixels: *Clouds by plane* 5 frames a second
  without it and 31–37 with it (the clouds at 40–45%), walking under the clouds 9 without and 29 with it (55%).
  The choice is remembered in the browser; presets switch it on with `smooth: true` (*Clouds by plane* does) and
  never off. How: the volumes are drawn into a smaller picture of their own, after the rest of the scene was
  drawn into it for its depth only, so what stands in front of a volume still hides it; that picture goes over
  the view. Along the edge of something in front of a volume the volume can be a pixel or two off.
- **Faster while moving.** Drawing the volume costs per pixel, most of all from the ground, where every pixel of
  the sky looks along all of the data. With *Appearance → Performance → Faster while moving* (off by default) the view is drawn
  with fewer pixels while the camera moves (walking, flying, orbiting, flying around): as many as keep it at 30
  frames a second or more, down to 30% of the size in each direction, and sharp again when it stands still.
- **Extra layers.** *Extra layers* in the panel draws other parameters in the same view as the main one:
  *+ Add layer*, then its parameter, how it is drawn (*Volume – fill above*, *Volume – fill below* or
  *Isosurface*), its value, and for a volume its colour map (stretched over what is filled) and density, for an
  isosurface its colour. E.g. the wind speed above 80 kt in *turbo*, the jet stream, over the clouds in *greys*. A
  layer can be of any parameter of the collection: one that is not loaded yet is loaded along with the main one
  from then on (a new request per time), and the derived cloud fraction and relative humidity can be chosen
  when they are there. Volume layers follow the animation and its in-between frames like the main volume. The
  volumes are drawn one after the other, not through each other: the one further from the camera's height first
  (the jet stream behind the clouds seen from the ground, in front of them from above), so where two overlap at
  the same height one covers the other. An isosurface layer is computed on the main thread with every new time,
  and stands still during in-between frames.
- **Clouds moving with the wind.** When the collection also has the wind speed and direction, the list has a
  second cloud parameter: *Clouds moving with the wind: from temperature + dew point + wind*. It shows the same
  clouds, and loads the wind with them for the in-between frames of an animation (*In between*, with only the
  volume shown). Plain in-between frames mix the values of the two times at every point; drawn above a threshold,
  the mix of two different shapes is smaller than either, so the clouds shrink half way between two times and
  grow again (a third less cloud half way, in a test with hourly DINI data). With this parameter two things
  differ. The first time is read where the air came from since then and the second where it will have gone to,
  each by its own wind, so a cloud that travels with the wind travels, instead of fading out there and in here.
  And the two times are mixed as clouds (opacity and colour) instead of as values, so what forms or dissolves
  within the hour keeps its outline and fades in or out. In the same test the amount of cloud then stays the same
  between the times. It loads twice the data (four parameters instead of two). Only the horizontal wind is used;
  with other ways of drawing (isosurfaces, slices) the in-between frames are the plain ones.
  Choosing either cloud parameter by hand (in the panel or
  the view bar) gives it the look of the cloud preset: a volume filled above 80.5% in *greys* over a fixed
  0–100%, density 1.6, clouds from 50% relative humidity and vertical scale ×10 (`CLOUD_STYLE` in `src/main.js`);
  choosing another parameter again brings back the look from before.
- **Kinds of levels.** EDR gives no usable vertical CRS here (`customvrs`), so the kind is told from the
  collection and parameter names: `…pl` are pressure levels (hPa), `…hagl` / `…height` heights above ground
  (m), anything else model levels (1 = top). Levels that are not whole numbers, between 0 and 100 and reaching above 1.5, with
  nothing in the names, are heights in km (the 0.125, 0.375, … km of a 3D radar composite): model and pressure levels are
  whole numbers. Requests use the collection's own level values: a run of
  consecutive levels as a range (`z=200/850`), otherwise a list. *Level from/to* select a range of those values,
  and switch to all levels when a collection has other levels than the previous one. Pressure levels are drawn at
  their ISA height and heights at their height, with labels like `500 hPa`, `1000 m` or `2.125 km`; model levels are spaced
  evenly, by their pressure in *Pressure altitude* mode, or at one height each in *Height per level* mode.
- **Large grids.** To keep sliders smooth at full resolution: isosurfaces of grids above 500k points are
  computed in a web worker (`src/isoworker.js`), only for the newest slider value, while the previous surface
  stays visible; while only the volume is shown no isosurface is computed at all. The volume threshold and
  density are shader settings and follow the slider directly; streamline starting points follow once the slider
  settles. The view is only drawn when something changes, so an idle view costs almost nothing. If dragging the
  camera is still heavy, lower the volume *Quality* (ray-marching steps) or use a horizontal or vertical step.
- **Empty parts of the volume.** Most of a volume filled above a threshold is empty, and sampling every texel
  along every ray through it took most of the drawing time, also when nothing was drawn at all (a threshold above
  the highest value). With each volume texture goes the lowest and highest value around every block of 8 × 8
  texels and 2 to 8 levels, around every column of 32 × 32 texels over all levels, and of the whole volume
  (`src/volume.js`). Where the threshold, band or fill-below draws nothing within that range the ray jumps: up to
  7 texels by the blocks, 31 by the columns, and on the globe up to 64 where it is beside the data; nothing of
  the whole volume to draw means it is not sampled at all. In the flat view a jump is a whole number of steps, so
  the picture is the same as without; on the globe the steps fall elsewhere, which only shifts the fine noise.
  The globe conversion of every sample takes two trigonometric functions instead of eight. A volume that is
  filled nearly everywhere (fill below a high value) gains nothing; lower *Quality* or use a step for that.
- **Errors.** When a server cannot be reached or refuses a request, the message shows in the middle of the view as
  well as in the status line of the panel, with *Try again* to repeat what failed (a preset, opening a collection
  or loading a time) and *Close*; it also goes away when the next action starts. What is shown stays as it was. A
  browser tells a page only that a request failed, not why, so "no answer" covers a server that is down, a host
  that cannot be reached, a missing CORS header and an https certificate the browser does not trust (open the
  server's address in a tab once to accept a self-signed one). A request that got no answer is tried three times
  within 1.5 s first. While a collection is being opened the view shows *Opening collection…*.
- **Shader programs.** three.js deletes a shader program when the last material using it is disposed. Building
  the scene for another area or grid, or the base map arriving, disposes materials and makes the same kinds again,
  so the same programs were compiled and linked again before the first frame of the new scene. The viewer keeps
  every program it has used (there are only some tens of different ones), so only a kind of material that was not
  shown before is compiled.
- **Points read.** The HUD shows how many values were read from the server (grid × levels × parameters), how
  many of them had no data, and with a horizontal step how many points are shown after averaging.
- **View controls.** The bar at the top left of the 3D view has the parameter and the time (changing either
  loads it; ‹ › step to the previous or next time), the threshold (the first isosurface value, also the
  volume's fill threshold) with the volume density below it, how it is shown (volume filled above, below or in a band around the threshold, or
  an isosurface) and the vertical scale. They drive the same controls as the panel and stay in sync with it.
- **Animation.** ▶ on the time line at the bottom of the view steps through the times of the run and wraps around; ⏸ pauses, ⏹ stops
  at the first time of the loop, ⏮ and ⏭ beside them step a time back and on while it does not play, and *Now* stops at the time of the run nearest to the present (its first or last
  time when the run does not hold the present). The loop-length menu (*all times*, or 6, 12, 24 or 48) limits the loop to that
  many times from the time shown when ▶ is pressed (shifted back when the run ends sooner); pausing and playing
  again keeps the loop, and the block bar dims the times outside it. The menu next to ▶ sets the time per
  frame, and *ahead* how many next times are loaded while one is shown (1–3, default 2:
  more keeps the server busy, which matters when every new time takes seconds). Every loaded cube stays in memory
  (up to 3 GB, oldest used dropped first), so a second loop, or going back to a time, needs no request. The
  *Load* button also uses the cached times. A manual load or time change stops the animation. The sun,
  moon and stars move smoothly while animating: their time runs on from the shown time to the next one during the
  frame (and waits there while the next time is still loading). *Appearance → In between* (default
  continuous, or every 5–30 minutes) also shows the data interpolated between two loaded times while animating,
  linearly (directions the shorter way round), so the motion is smoother without loading more data. When only
  the volume is shown, this is done on the graphics card: the next time goes into a second 3D texture once per
  step and every in-between frame only changes the blend, so it costs nothing on the main thread (continuous
  then means every drawn frame). With isosurfaces, slices or streamlines the values are interpolated on the
  CPU: continuous with isosurfaces means the next in-between frame as soon as the isosurface worker has finished
  the one before (as smooth as it can compute), otherwise every 5 minutes. Cubes are downloaded, parsed
  and averaged in two web workers (`src/cubeworker.js`), so loading the next times does not hold up the view.
- **Time line.** The bar at the bottom of the view has a block per time of the run: filled when in memory,
  partly filled while loading (by level requests done or bytes received), lightly filled when in the local
  cache, the shown time framed. Its playhead follows the shown moment, smoothly while animating, and its label
  gives that moment. Click or drag it to show any moment, also between two times (pauses the animation): blended
  on the graphics card when only the volume is shown, interpolated otherwise, following *In between* (off: the
  nearest time). Times not in memory yet are loaded when touched, most recently touched first and at
  most *ahead* at once; meanwhile the nearest time in memory is shown and the playhead already follows the
  pointer, and the moment appears when its times arrive. The texts in the bottom right (what is shown: the parameter, the time and run, the levels and the grid, the range, the sun and the moon; under them where you are while walking or flying, and the frame rate) describe the loaded time and only change when that changes, so they
  stay calm while animating.
- **Above the ground.** Orbiting (and flying around) the camera stays above the ground: at least a person's 1.7 m,
  flat and on the globe, so it does not go through the map or into the Earth.
- **Down and up.** With the mouse (*Orbit* and *Look around*), holding <kbd>Shift</kbd> takes you down to the
  ground and <kbd>Space</kbd> up again: the height above the ground changes by a part of itself (from 1000 km
  down to 100 m in 8 s, the last metres as calmly as the first kilometres), down to a person's height. Orbiting,
  the orbit point stays where it is, so the view levels out on the way down and looks down again from higher up;
  looking around, the view stays as it is. While flying with the keys they are still the boost and the stop.
- **Move.** *Move* in the view bar chooses how you move through the scene, one way at a time: *Orbit (mouse)*, *Look around (mouse)*,
  *Fly (keys)*, *Walk*, *View from space (stationary)*, *Fly around (from space)*, *Fly around (from space, slow)* (a turn in eight minutes instead of two), *Fly around (as plane)* or *Fly around (as plane, slow)*. It follows what you do (a flight key flies, the mouse orbits again), and
  changing it leaves you where you are.
- **Looking around.** *Move → Look around (mouse)* is the other way to use the mouse: you stay where you are,
  dragging turns the view (it follows the mouse, as while walking) and the wheel moves you forward and back along
  the line of sight, a part of your height above the ground per notch (slowly near the ground, fast from high up).
  Dragging with the right button moves you over the ground, as if you drag the ground along: sideways, and forward
  and back along your heading; with <kbd>Shift</kbd> up and down. Also faster the higher you are.
  Without dragging, <kbd>Shift</kbd> and <kbd>Space</kbd> take you down and up (see *Down and up*).
  Orbiting turns the camera around a point far ahead, which swings you away from where you stood: awkward after
  walking or flying to a place. The choice between the two stays: after flying with the keys or after walking the
  mouse does what was chosen last.
- **Fly around (from space).** *Move → Fly around (from space)* circles the camera slowly around the data (one turn in two
  minutes, rising and sinking a little), from a distance where all of it is in view. While the animation plays
  it moves with it, at the pace of the chosen frame time, and waits while a time is still loading and when the
  loop wraps; without an animation it circles on its own. Dragging and zooming still work while it circles;
  flying with the keys stops it. While flying around by itself (from space or as a plane) the labels along the
  box are a third of their size. *View from space (stationary)* takes the camera to the same place to look from
  (all of the data in view, from the side you were looking from, in 3 s) and leaves it there: the animation
  plays under a camera that stands still. Dragging and zooming work there too. Presets start it with
  `tour: 'still'`.
- **Fly around as a plane.** *Move → Fly around (as plane)* flies the camera through the data by itself, like a
  fast plane on autopilot: a figure of eight over the data area in two and a half minutes (over the DINI domain
  some 70 km/s over the map), its height changing all the time within what a plane flies: climbing and descending between 22% and 58% of
  the data's height (of the model levels: with DINI some 1 to 4.5 km; two waves of different length over each
  other, so no two stretches are alike) and once a lap slowly up to 84% (some 10 km) and down again, over the
  middle of the area, for a while above the clouds, the nose along
  its course and banking into its turns, up to 40°. It starts from where the camera is and eases onto its
  course in 4 s; on the globe the same course lies over the curved data, the nose down to the horizon. Like
  *Fly around* it moves with the animation while that plays. A flight key takes over from the autopilot, at the
  speed and attitude it had; the mouse goes back to orbiting (or looking around). *Fly around (as plane, slow)*
  flies the same course in four times as long (ten minutes), banking less. Presets start them with
  `tour: 'plane'` or `tour: 'plane-slow'`.
- **Fly around as a space ship.** *Move → Fly around (as space ship)* flies the plane's course in twice as long
  (five minutes a lap), and in the two stretches where the plane is at its highest, a third of a lap before and
  after the middle, far up: to 100 km of the map (in true scale 100 km; at least well above the data where its
  heights are stretched) and back, so one flight shows the clouds from among them and from space. The heights
  are mixed by their logarithms, so the climb is as calm in its first kilometres as in its last tens; some 6% of
  the lap is above 50 km each time. Its view stays nearly level with the Earth's surface: it looks along the
  ground under its course, not up along its climb, 10° below the horizon, so the horizon is in the upper part of
  the view and the Earth fills the rest at any height; and it hardly banks (an eighth of what the plane does, 5° at
  the most). Choosing it under *Move* also switches *Minimap and HUD* on, so you see where you are from far up. Presets
  start it with `tour: 'ship'`, and set the minimap themselves (`minimap: true`).
- **Sky on the globe.** From a height the horizon of the globe lies below the horizontal (the more the higher you are): the sky reaches down to it, instead of ending at the horizontal.
- **Frame rate.** *Appearance → Frame rate* (on by default) shows in the bottom right of the view the frames
  drawn per second, the longest gap between two drawn frames (a stutter shows up there, orange above 50 ms) and
  the main-thread time per frame. The view is drawn on demand, so it says *idle* when nothing moves.
- **Background loading.** *Data → Load the other times in the background* (off after every page load) loads the other times
  of the run one at a time while not animating, forward from the shown time and then from the start, skipping
  those in memory or in the local cache, so they are there when you step, scrub or animate. It waits while
  animating (which loads ahead itself), scrubbing or loading, and while the tab is hidden; each time is loaded
  at most once per session.
- **Local cache.** *Data → Local cache* (default and at most up to 12 GB, or less when the browser allows the site less storage, as Firefox with at most 10 GB; the panel then says so) keeps the loaded times of a run in the browser
  (IndexedDB, `src/framestore.js`), decoded as the viewer uses them, so they are back in a fraction of a second,
  also after a reload or on another day; the least recently used are dropped beyond the limit. *Clear* removes
  them all, and the times in memory, so they are loaded from the server again (*Load* uses the caches). Only times of a run (an instance) are kept, as their data does not change. In the block bar they show
  as lightly filled blocks. Besides, the browser's own HTTP cache keeps geoservices responses for 10 hours.
- **Flying.** Fly through the scene with the keyboard, like a plane: <kbd>W</kbd>/<kbd>S</kbd> throttle (S slows
  down, and past zero flies backwards, up to the same top speed), <kbd>↑</kbd>/<kbd>↓</kbd> pitch the nose down and up, like a flight stick (hold <kbd>↓</kbd> for a loop, about 30 s),
  <kbd>←</kbd>/<kbd>→</kbd> roll, <kbd>A</kbd>/<kbd>D</kbd> rudder, <kbd>R</kbd> levels out (wings level, nose to
  the horizon, keeping the heading), <kbd>Space</kbd> stops and <kbd>Shift</kbd> gives 2× throttle and top speed.
  While flying the camera has its own attitude, so it can roll, fly upside down and loop. A banked plane turns by
  itself, more at speed, as in a coordinated turn; rotation rates build up and fade smoothly, and the speed is
  kept until you brake. The throttle starts slowly and builds up: from a walking pace near the ground (faster the
  higher you are), growing by about its own size every second, up to a top speed that is a fraction of the area
  per second. The
  bottom right shows the position (lon/lat), the height (model level, or km), the speed, the heading, and the
  pitch and bank (upside down when the bank is over 90°). On the globe, up is the local vertical. Using the mouse
  hands back to orbiting: the view levels and the orbit point moves to the data ahead. Keys are ignored while a
  panel field has the focus; click the view to fly again. *Appearance → Sky with horizon and stars* adds a
  reference while flying: a sky dome with the true horizon and stars, infinitely far away. *Earth surface around
  the data* continues the base map, as a reference for height and motion when flying low. The preset switches
  both on.
- **Walking.** *Move → Walk* puts you on the ground like a person instead of flying: it glides down to
  De Bilt (the Netherlands) in 2.5 s, south of the KNMI and facing it, eyes 5 m above the ground (in true scale,
  whatever the vertical scale; *Appearance → Eye height while walking* sets it, from a person's 1.7 m up to 1 km, rising
  or sinking smoothly to it). *Visibility* (also when not walking) sets how far you see over the map (1–300 km, or off): everything fades
  into the haze as in real air, instead of the depth haze of *Appearance*, which is relative to the size of the
  data and hardly shows on the ground: of anything, exp(−3 × distance / visibility) is left (5% at the
  visibility, the meteorological optical range), the rest is the colour of the haze, light by day and dim at
  night. That goes for the ground, the KNMI and the earth around the data, and for the clouds by their real
  distance (heights unstretched). The haze is the lowest 1.5 km of the air, so what is above it is seen through
  only a part of it: high clouds, the sky, the stars, the sun (dimmer and redder when low) and the moon are
  nearly clear straight up and lost in the haze towards the horizon, where sky and ground meet in it. The KNMI stands there while walking as a reference for size: the tower
  with its white radar dome (about 44 m to the antenna, a dome of about 7 m) and, low poly, the main building,
  building C and an annex from the [3D BAG](https://3dbag.nl) (LoD 2.2, CC BY 4.0; `src/knmibuildings.js`). They
  have their true size on the map (`KNMI_SCALE`): their footprint always, and at vertical scale ×1 their height
  and so their true shape. The *Vertical* scale stretches their height as it does the heights of the data, so the
  top of the tower is always as high as data at 44 m (you, on foot, are not stretched). At vertical scale ×1
  everything is in true scale: a cloud at 1 km is 1 km above you. You start
  350 m south of the tower. A line goes straight up through the tower, as through the Earth's axis, 10 km
  high; and on the ground around its foot lies a
  compass rose of 300 m in radius, true north up: the 32 points of the compass as a star (north in red), a mark
  per degree, the degrees every 10 and the letters of the eight winds. <kbd>W</kbd>/<kbd>S</kbd> forward and back, <kbd>A</kbd>/<kbd>D</kbd>
  strafe (step aside), <kbd>←</kbd>/<kbd>→</kbd> turn, <kbd>↑</kbd>/<kbd>↓</kbd> look up and down, <kbd>R</kbd> looks
  straight ahead again, <kbd>Shift</kbd> 3× the pace, <kbd>Space</kbd> stops. Holding <kbd>Space</kbd> raises your eyes and holding
  <kbd>Shift</kbd> while standing still lowers them, by a part of their height per second as when orbiting, from
  a person's 1.7 m up to 20 km (above the clouds); the eye height menu shows the height they are at. The mouse works as in a video
  game while its left button is held: the mouse is captured (the cursor goes, and there is no edge of the
  screen to stop at) and moving it turns you and looks up and down; meanwhile the arrow keys walk and strafe
  like <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>. Letting go gives the mouse back. With the right button
  held you drag the scene instead: the view follows the mouse, as in a panorama (and as in *Look around*). *Appearance → Walking pace* sets the speed over the map, from walking at 5 km/h up to 500 km/s (default
  a car's 100 km/h), in true scale like the walker: at 5 km/h you cover 5 km of the map in an hour. The bottom
  right shows it. It works the same on the globe, where the ground curves away with the Earth, and ticking or
  unticking *Globe* keeps you where you are, at the same height and looking the same way (walking, flying or
  orbiting). While walking, the map under the
  data and the earth around it lie at the bottom of the data, a hair apart (normally they are drawn well below it,
  which from the ground would be a cliff above you), and the labels along the box are a quarter of their size.
  The bottom right shows the position, pace, heading and how far you look up or down. <kbd>Esc</kbd> or
  another choice of *Move* changes nothing but who has the camera: you stay where you are, over the same ground and in
  the same haze; the mouse orbits from there, and the keys fly on from there (until a preset or *Reset view*
  gives a new view). *Visibility* is always in the view bar (the walking pace and the eye height are in the panel, under *Appearance*: the speed and the height you have are in the HUD at the top of the view); the visibility works in every
  mode, also seen from above the haze. The map under the data and the earth around it follow you with a grid that is fine at your feet
  (across pieces of hundreds or thousands of km the graphics card cannot tell the depth and distance of the
  ground near you), on the globe below 200 scene units of height; from higher up they are as in the overview. *Appearance → Minimap and HUD* (off by default; starting to walk or to fly with the keys switches it on, as do the clouds presets, `minimap: true`) shows a small map in the lower left of the view (just above the key help where there is room beside the time line, otherwise above the time line; the × in its corner hides it again), in every way of
  moving: the data area as a rectangle, coastlines and borders, the KNMI (De Bilt), FMI (Helsinki), MET Norway (Oslo) and
  the three ECMWF sites (Reading, Bonn, Bologna), where you are and which way you look,
  and a wedge for what you can see, as wide as the view and as long as the visibility when one is set. With it comes a compass, a strip at
  the top of the view as in a game (under the view controls, or at the very top when those are folded away): the direction you look at in the middle (and in degrees under it) with 50° to either side,
  north, east, south and west, the four between them, a number every 30° and a mark every 5°, against true north (also on a
  rotated grid and on the globe; looking straight down it is the direction of the top of the view). To the left of the compass are the speed (what you cover over the map, in km/h or km/s; while walking the pace as it feels) and the height above the ground (km, or m below 1 km), in the lit segments of a digital clock, white as the compass' letters. To the right of the compass (under it where there is no room) a clock shows the date and time
  shown, in UTC, as the lit segments of a digital clock; it follows the animation, also between two times. *Appearance → Ground grid* (on by default) draws thin blue lines on the ground there (blue, to tell them from the grey grid cells of the data), every 100 m,
  1 km, 10 km and 100 km over the map, for a sense of distance; the finer ones fade out towards the horizon, and the higher your eyes
  are the fewer there are (each kind is gone once you are higher than its lines are apart).
  *Base map → Plain ground (no map)* gives the ground one colour instead of a map, of which a
  whole area is one blurred pixel at your feet. *Appearance → KNMI De Bilt* (on by default) shows the KNMI
  also when not walking, as a reference for size and place (zoom in on De Bilt: the mouse wheel zooms in on what is
  under the mouse, and the near plane follows the camera's distance to the orbit point and the ground, so it is
  not cut away). Loading the same area with another
  horizontal or vertical step keeps you (walking, flying or orbiting) at the same place on the Earth.
- **Presets.** The *Presets* section applies a complete view in one click. The KNMI presets all use
  `geoservices.knmi.nl` (`uwcw-ha-det-dini-5p5km.ml`); three of them (`featured: true`) are listed on top, the
  others under the collapsed *More presets*. A preset can load more times ahead while animating (`prefetch`, the
  *ahead* choice of the animation bar; 2 without it) and the other times in the background while not animating
  (`bgLoad: true`, *Load the other times in the background*; off without it). The first one in the list in the
  code, *Jet stream – DINI (geoservices)*, is also the start view. Presets are defined in the `PRESETS` list in
  `src/main.js`.
  - *Jet stream – DINI (geoservices)*: KNMI UWCW HARMONIE DINI from
    `geoservices.knmi.nl`, on the model's native rotated pole grid (`crs=native`, no resampling to lon/lat),
    wind speed on the full model domain, every 4th model level from level 4 (8 levels per request), 4×4
    averaged, as a volume filled above 50 kt with vertical scale ×50, with the sky and the earth surface on.
  - *Clouds from space – DINI (geoservices)*: the derived cloud fraction from air temperature and dew point (see
    *Clouds from temperature and dew point*; clouds from 50% relative humidity) moving with the wind (see *Clouds
    moving with the wind*), every 2nd level from level 4, as a volume filled above 80.5% in the *greys* colour map
    over a fixed 0–100% (the same shades for every time), density 1.6, in true scale (vertical scale ×1), on the
    globe, seen from high above the south of the domain, with the sun, moon and star names, 150 km visibility
    (`visibility`; presets without it switch it off), without the box around the data (`box: false`), continuous
    in-between frames and 4 s per time when animating (`frameTime`). With step 2 geoservices sends every 2nd cell
    of the native grid (`resolution-x`/`resolution-y`, see *Server resolution*): a time is 44 levels of 338×282
    of the 676×564 cells with four parameters, some 18 MB to download in 4 requests of 11 levels
    (`levelsPerRequest: 11`), each about 10 s. Presets can set the colour map, the volume colour and a fixed colour-bar
    range (`colormap`, `volColor`, `range`); presets without them use *turbo*, the filled range and the auto
    range. `cloudRh` sets the critical relative humidity.
  - *Clouds by plane – DINI (geoservices)*: the same clouds, seen from a plane that flies through them by itself
    (`tour: 'plane-slow'`, see *Fly around as a plane*), in the light of the shown time (`realLight: true`, see
    *Realistic light*), without the grid cells (`gridCells: false`). It does not start the animation by itself; ▶
    plays it at 8 s per time (`frameTime: 8000`), and waits for the times that are not loaded yet.
  - *Jet stream core on the globe – DINI (geoservices)*: the jet stream data on the globe, only the core of the
    jet stream (filled above 93.5 kt, density 0.83, vertical scale ×25), with the sun, moon, stars and star names,
    continuous in-between frames, seen from the south-east. Presets can set their own camera view
    (`view: { azimuth, elevation, distance }`), and switch the globe, sun and star names on or off.
  - *Jet streams – global (ECMWF IFS, meteocore)*: ECMWF IFS from FMI's meteocore, wind speed on all 14 pressure
    levels (1000–10 hPa), the whole Earth resampled by the server to 720×360 points (one level per request:
    meteocore counts two values per cell against its limit of a million), on the globe filled above 33 m/s,
    with the sun, moon, stars and star names, flying around the Earth's axis.
  - *Jet stream – Nordic (MEPS, meteocore)*: the MEPS forecast from FMI's meteocore
    (`https://meteocore.app.meteo.fi/edr`), wind speed on 13 pressure levels (1000–50 hPa) at their height,
    filled above 25 m/s (≈ 50 kt) with vertical scale ×75. The full domain at the native 2.5 km grid is over
    meteocore's limit of a million values per request, so the server resamples it to 300×300 points.
- **Server resolution.** *Server resolution* (e.g. `300x300`) asks the server to resample the data to that
  many points in x and y (EDR `resolution-x` / `resolution-y`), for servers that support it; empty uses the
  server's own grid. Unlike the horizontal step, which averages after downloading, this makes the requests
  smaller, which servers with a size limit need for large areas.
  On a native grid whose size the server gives in `crs_details` (adaguc-server), the *horizontal step* is
  asked from the server this way too: with step 4, `resolution-x/-y` for a quarter of the cells, so the server
  sends every 4th native cell instead of all of them, 16× less to send and parse. A server that ignores
  `resolution-x/-y` sends every cell, and the viewer averages them as before.

- **Native grid.** When a collection lists a rotated pole or a polar stereographic CRS in the cube's
  `crs_details` (adaguc-server with `crs=native`), the *Grid* selector offers it and uses it by default. The cube
  then comes back on the data's own grid, without resampling: for the server no reprojection, which makes a 3D
  radar composite five times faster to get. The scene is built in the grid's coordinates, where that grid is
  regular: rotated degrees, or the km of a polar stereographic grid (labelled `x 400 km`, `y -4000 km`).
  Borders are converted to match, the base map is requested from the WMS in the same `PROJ4:` CRS, and hover
  shows real lon/lat. The bbox fields stay lon/lat; as EDR requires, the request bbox is in the coordinates
  of `crs`, so it is converted to the box in grid coordinates that covers it, and the server returns the native
  cells inside that. A polar stereographic grid is drawn at the scale of its centre (the projection is only true
  to scale at its standard parallel); on the globe it lies at its real place, like lon/lat and rotated pole grids
  (the globe's volume shader knows these three).
- **Requests.** Levels are fetched at most 5 per request (`z=10/14`, `z=15/19`, …), 6 requests in
  parallel. *Levels / request* = 1 gives one request per level; a large value fetches the
  whole cube in one request. The levels are spread evenly over the requests (22 levels with at most 8 per
  request: 8, 7 and 7, not 8, 8 and 6): the requests run in parallel and a server reads level after level, so a
  load takes as long as its largest request. It is fastest with as many requests as the server handles at once: an
  adaguc-server runs 4 by default (`ADAGUC_NUMPARALLELPROCESSES`), and with more requests than that the rest
  wait. A collection and its list of instances are also asked at the same time.
  *Vertical step* n loads only every n-th level from *Level from* (e.g. 1, 4, 7, … for 3), requested as a
  list (`z=1,4,7,10,13`); that means fewer requests and faster loading, at a coarser vertical resolution.
- **Fog and mist.** *Visibility → from the model: fog and mist* (view bar) shows fog and mist as the model has
  them: its own visibility at 2 m (`visibility_in_air_hagl`), which the model diagnoses from its cloud water and
  rain. The model levels offered here have neither, so from temperature and dew point only where the air is
  saturated follows, not how thick the fog is. The field comes from the collection with the near-surface fields
  beside the open one (the same name ending in `.hagl` instead of `.ml`), asked on the grid of the data for the
  shown time and the next: one level and one parameter, so a small request per time (the near-surface fields can
  come a run later than the model levels: then the newest run that has them is used). Two things follow from it.
  On the ground lies a white layer, as opaque as the fog hides the ground: nearly all of it below 200 m, most of
  it in fog (below 1 km), a veil in mist (below 5 km), nothing from 15 km; a yellow line on the ground surrounds
  the mist (where the visibility is 5 km) and an orange one the fog within it (1 km), a pixel and a half wide at
  any distance. And around the camera the visibility of
  the haze is the model's where the camera is, while it is low: fully below 150 m above the ground, not at all
  above 600 m (from higher up the haze of the whole view would hide what is clear elsewhere, and the layer on the
  ground shows the fog instead); the model stops at 50 km, which counts as clear air. Between two times of an
  animation both follow the shown moment. The large and medium airports within the area are dots on the ground
  (the large ones larger; from [OurAirports](https://ourairports.com/data/), public domain,
  `public/data/airfields.json`, fetched when fog and mist are first shown): light where the air is clear, yellow
  where the model has mist on them (a visibility below 5 km) and red where it has fog (below 1 km). The dots show
  through the clouds: they are drawn once more at the end, over the volumes (still behind the Earth). A small
  legend at the right of the view says what the layer, the two lines and the dots are, while fog and mist are
  shown. Hovering gives the visibility at the ground under
  the mouse, with *fog* or *mist*, also where no surface or slice is under it; on an airfield its code, name and
  visibility. A collection without such fields beside it says so in the status line: geoservices.knmi.nl
  has the near-surface collection, but not (yet) the visibility in it, so there is no preset for it now. `src/fog.js`.
- **True scale.** Heights are in the map's km: at *Vertical scale* ×1 everything is in true scale (a cloud at
  1 km is 1 km above the map, on the globe a thin layer around the Earth). The vertical scale (×1 to ×100) is the
  only thing that stretches heights: those of the data, and of the KNMI with them; the walker and the walking
  pace are never stretched. The cloud presets are in true scale; the jet stream presets stretch the heights (×20 to
  ×75), as a jet stream is some 10 km high over thousands of km.
- **Vertical coordinate.** Of model levels; *Height per level* is the default, when the app starts and for every
  preset (a preset can name another with `vmode`). *Model level index* spaces levels evenly, which stretches the
  boundary layer where the 10 °C surface lives. *Pressure altitude* also loads
  `air_pressure_ml` and places every grid point at its ISA altitude. *Height per level* places every model level
  at one height above the surface, as it is in one column of the model at the centre of the area, asked once per
  collection with an EDR position query of a few kB: the pressure, and the temperature and dew point when the
  collection has them. With those the thickness of every layer follows from its own air (the hypsometric
  equation, with the virtual temperature), so the heights are the model's; without them they are the ISA altitude
  of the pressures, which is a few percent off where the air is colder or warmer than the standard atmosphere
  (2–5% too high in a column with 2 °C at the ground). The lowest level is at 0 m. It loads no pressure field with the times, and the
  scene keeps its shape from time to time, so the in-between frames of an animation stay on the graphics card;
  the heights do not follow the terrain or the weather (model levels do: over mountains they are higher than
  drawn). Evenly spaced, a cloud at 1 km is drawn as high as one at 15 km. When the heights cannot be loaded the levels stay evenly spaced and the status line says so.
  Whenever levels are drawn at their height (this mode, *Pressure altitude*, pressure levels and heights) the map
  under the data and the earth around it lie at 0 m, so a cloud at 500 m is 500 m above the map (or at the lowest
  of the data, where that is below 0 m); with evenly spaced model levels they lie a little below the lowest level,
  apart from each other, and at it while walking.
- **Isosurface / volume.** The threshold values can be drawn as marching-cubes isosurfaces,
  as a ray-marched volume (soft band around each value, or fill above/below the first value),
  or both.
- **Full model domain.** The *Full model domain* button sets the bbox to the collection's
  extent (≈ −42…39°E, 38…70°N, 676×564 points per level at the server's native spacing) and
  loads it. *Horizontal step* `auto` averages blocks of n×n points while loading so each level
  stays below ~100k points (2×2 for the full domain). Points outside the model domain come back as
  `-9999` and are treated as missing. *Netherlands* switches back to the default bbox.
- **Base map.** The bottom of the cube shows a GetMap image from the KNMI `baselayers` WMS
  (`https://geoservices.knmi.nl/wms?DATASET=baselayers`), requested in CRS:84 for the cube's
  bbox. Pick another layer or *None* under Appearance; vector borders are optional.
- **Depth haze.** Data further from the viewer fades slightly towards a blue-grey haze
  (Appearance → *Depth haze*, *Haze amount*). The fog range is fitted to the scene every frame,
  so the effect looks the same at any zoom level; the volume applies it per ray sample.
- Model level 1 is the model top (~14 hPa) and level 90 the lowest level near the surface.
- Hover over a slice or isosurface to read the value, position, model level and (if loaded)
  pressure.

## Files

- `src/edr.js` – EDR URL parsing/building, CoverageJSON → regular grid
- `src/isosurface.js` – marching cubes on a grid with per-point heights (`src/mctables.js`: its lookup tables)
- `src/isoworker.js` – computes isosurfaces of large grids off the main thread
- `src/streamlines.js` – particles with trails moving with the derived wind
- `src/clouds.js` – the derived cloud fraction from temperature and dew point
- `src/volume.js` – volume resampling, 3D texture and ray-marching shader
- `src/rotpole.js` – rotated pole CRS from WKT, rotated ↔ lon/lat
- `src/stereographic.js` – polar stereographic CRS from WKT, grid km ↔ lon/lat
- `src/gridcrs.js` – the native grid of a collection: either of these, and bbox conversion
- `src/cubeworker.js` – loads cubes off the main thread
- `src/framestore.js` – the local cache of loaded cubes (IndexedDB)
- `src/vectormap.js` – land and sea drawn from Natural Earth vectors (the vector base map)
- `public/data/countries-50m.json` – the Natural Earth 1:50M countries and land (world-atlas 2.0.2), for the borders
  and the vector base map: in the repository (756 kB, 230 kB gzipped), so no remote service is asked for it
- `src/knmibuildings.js` – the low-poly KNMI buildings in De Bilt (3D BAG, LoD 2.2; 34 kB), shown while walking
- `src/vectorworker.js` – draws the vector base map off the main thread
- `src/sun.js` – positions of the sun, the moon and the stars at a time
- `src/stars.js` – the stars up to magnitude 5 from the Yale Bright Star Catalogue (generated)
- `src/globe.js` – the globe projection: flat scene ↔ sphere
- `src/colormaps.js` – colour maps, shader texture and colour bar
- `src/main.js` – scene, UI wiring, slices, labels, picking
- `public/favicon.svg` – the icon: the ADAGUC globe seen from space, with a data cube and a jet stream
- `vite.config.js` – dev server and build settings

## Licence

Copyright 2026 Maarten Plieger. Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE)
for the third-party parts: the marching cubes tables from three.js (MIT), and the bundled three.js (MIT) and
topojson-client (ISC).
