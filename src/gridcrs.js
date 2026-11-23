// The native grid of a collection: a rotated pole (rotpole.js) or polar stereographic (stereographic.js) grid that
// the scene works in, instead of lon/lat. Both are a projection object with
//   toGeo(x, y) → [lon, lat] and toRot(lon, lat) → [x, y]: between the grid's coordinates and real lon/lat,
//   proj4: its PROJ string (for the base map), label and name: for the panel and the HUD,
//   degrees: whether the grid coordinates are degrees (a rotated pole) or lengths (false),
//   unit: the unit of the grid coordinates, kmPerUnit(x, y): km of the Earth per unit along x and y there,
//   params: what makeProjection needs to make it again (in a worker).
import { parseRotatedPoleWkt, makeRotatedPole } from './rotpole.js';
import { parsePolarStereographicWkt, makePolarStereographic } from './stereographic.js';

export function makeProjection(params) {
  if (!params) return null;
  return params.kind === 'stereographic' ? makePolarStereographic(params) : makeRotatedPole(params);
}

// The bbox [minx, miny, maxx, maxy] that covers bbox [x0, y0, x1, y1] after transform(x, y). The edges are sampled,
// because they are curved in the other coordinates (fine as long as no pole is inside the bbox).
function transformBBox(transform, [w, s, e, n], steps = 32) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i <= steps; i++) {
    const f = i / steps, a = w + (e - w) * f, b = s + (n - s) * f;
    for (const [u, v] of [[a, s], [a, n], [w, b], [e, b]]) {
      const [x, y] = transform(u, v);
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  const r = (v) => +v.toFixed(4);
  return [r(x0), r(y0), r(x1), r(y1)];
}

// Bbox in grid coordinates that covers a lon/lat bbox [W, S, E, N], for cube requests with the native crs.
export const bboxToRot = (proj, bbox) => transformBBox(proj.toRot, bbox);
// Lon/lat bbox [W, S, E, N] that covers a bbox in grid coordinates.
export const bboxToGeo = (proj, bbox) => transformBBox(proj.toGeo, bbox);

// The native CRS that a collection offers for cube requests and the viewer can place, as { crs, proj, bbox, size,
// cellsize } or null. bbox (outer cell edges), size (cells in x and y) and cellsize are the native grid, when the
// server gives them (adaguc-server does in crs_details); they let a client ask for fewer cells with
// resolution-x/-y.
export function nativeCubeCrs(collection) {
  const details = collection?.data_queries?.cube?.link?.variables?.crs_details || [];
  for (const d of details) {
    const proj = parseRotatedPoleWkt(d.wkt) || parsePolarStereographicWkt(d.wkt);
    if (proj) return { crs: d.crs, proj, bbox: d.bbox, size: d.size, cellsize: d.cellsize };
  }
  return null;
}
