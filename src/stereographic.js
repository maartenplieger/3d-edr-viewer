// Polar stereographic grids (PROJ +proj=stere with lat_0 = ±90, EPSG method "Polar Stereographic (variant B)"),
// such as the Dutch radar composites: a plane through the standard parallel, with x and y in km. The scene works
// in these grid coordinates, where the grid is regular; the functions here convert to and from real lon/lat for
// borders, the base map and read-outs. The object has the same shape as a rotated pole (rotpole.js): toGeo, toRot
// (to the grid's coordinates) and proj4.

const D = Math.PI / 180;

const number = (wkt, pattern) => {
  const m = pattern.exec(wkt);
  return m ? Number(m[1]) : null;
};

/**
 * Reads a polar stereographic CRS from WKT (WKT2 as PROJ writes it, or WKT1 with Polar_Stereographic). Returns
 * null for other CRSs.
 */
export function parsePolarStereographicWkt(wkt) {
  if (!wkt || !/Polar[ _]Stereographic/i.test(wkt)) return null;
  const latTs = number(wkt, /PARAMETER\["(?:Latitude of standard parallel|latitude_of_origin|standard_parallel_1)[^"]*",\s*(-?[\d.eE+-]+)/i);
  const lon0 = number(wkt, /PARAMETER\["(?:Longitude of origin|central_meridian|straight_vertical_longitude_from_pole)[^"]*",\s*(-?[\d.eE+-]+)/i) ?? 0;
  const ellipsoid = /(?:ELLIPSOID|SPHEROID)\["[^"]*",\s*([\d.eE+]+),\s*([\d.eE+]+)/i.exec(wkt);
  if (latTs == null || !ellipsoid) return null;
  const falseEasting = number(wkt, /PARAMETER\["False[ _]easting[^"]*",\s*(-?[\d.eE+-]+)/i) ?? 0;
  const falseNorthing = number(wkt, /PARAMETER\["False[ _]northing[^"]*",\s*(-?[\d.eE+-]+)/i) ?? 0;
  if (falseEasting !== 0 || falseNorthing !== 0) throw new Error('Polar stereographic with a false easting or northing is not supported');
  // The unit of the axes: the last length unit of the WKT (kilometre for the radar composites), in metres
  const units = [...wkt.matchAll(/(?:LENGTHUNIT|UNIT)\["([^"]*)",\s*([\d.eE+]+)/gi)].filter((m) => !/degree|radian/i.test(m[1]));
  const unitMetres = units.length ? Number(units.at(-1)[2]) : 1;
  return makePolarStereographic({ latTs, lon0, a: Number(ellipsoid[1]), rf: Number(ellipsoid[2]), unitMetres });
}

/**
 * latTs: the standard parallel (where the scale is true; below 0 for the south pole), lon0: the meridian that
 * points down from the north pole (up from the south pole), a: the semi-major axis in metres, rf: the inverse
 * flattening (0 for a sphere), unitMetres: the unit of x and y.
 */
export function makePolarStereographic({ latTs, lon0 = 0, a = 6378137, rf = 298.257223563, unitMetres = 1 }) {
  const south = latTs < 0, sign = south ? -1 : 1;
  const f = rf ? 1 / rf : 0, e2 = 2 * f - f * f, e = Math.sqrt(e2);
  const A = a / unitMetres; // in the grid's unit
  // Snyder, Map Projections: A Working Manual, (15-9) and (14-15), for the north pole; the south pole mirrored
  const tOf = (phi) => Math.tan(Math.PI / 4 - phi / 2) / ((1 - e * Math.sin(phi)) / (1 + e * Math.sin(phi))) ** (e / 2);
  const mOf = (phi) => Math.cos(phi) / Math.sqrt(1 - e2 * Math.sin(phi) ** 2);
  const phiTs = Math.abs(latTs) * D;
  // The distance from the pole per unit of t: at the pole itself the standard parallel has no meaning for it
  const k = Math.abs(latTs) === 90 ? (2 * A) / Math.sqrt((1 + e) ** (1 + e) * (1 - e) ** (1 - e)) : (A * mOf(phiTs)) / tOf(phiTs);
  // The series for the latitude from the conformal latitude, Snyder (3-5)
  const c2 = e2 / 2 + (5 * e2 ** 2) / 24 + e2 ** 3 / 12 + (13 * e2 ** 4) / 360;
  const c4 = (7 * e2 ** 2) / 48 + (29 * e2 ** 3) / 240 + (811 * e2 ** 4) / 11520;
  const c6 = (7 * e2 ** 3) / 120 + (81 * e2 ** 4) / 1120;
  const c8 = (4279 * e2 ** 4) / 161280;
  // As the radar files give it: the ellipsoid in metres, and the unit of the coordinates apart. (The ellipsoid itself
  // in km gives the same coordinates, but a WMS can refuse it.)
  const b = +(a * (1 - f)).toFixed(6);
  const units = unitMetres === 1000 ? '+units=km' : unitMetres === 1 ? '+units=m' : `+to_meter=${unitMetres}`;
  const proj4 = `+proj=stere +lat_0=${south ? -90 : 90} +lon_0=${lon0} +lat_ts=${latTs} +a=${a} +b=${b} +x_0=0 +y_0=0 ${units}`;
  return {
    kind: 'stereographic',
    name: 'polar stereographic',
    params: { kind: 'stereographic', latTs, lon0, a, rf, unitMetres },
    latTs, lon0, proj4,
    // For the same conversion in a shader (see volume.js): x, y = k t(lat) (sin, ∓cos)(lon − lon0), with the
    // eccentricity e in t and sign −1 for the south pole
    k, e, sign,
    degrees: false, // grid coordinates are lengths, not angles
    unit: unitMetres === 1000 ? 'km' : unitMetres === 1 ? 'm' : `× ${unitMetres} m`,
    label: `polar stereographic (true at ${Math.abs(latTs)}°${south ? 'S' : 'N'}, lon_0 ${lon0})`,
    // grid (x, y) → [lon, lat]
    toGeo(x, y) {
      const rho = Math.hypot(x, y);
      const chi = Math.PI / 2 - 2 * Math.atan(rho / k);
      const phi = chi + c2 * Math.sin(2 * chi) + c4 * Math.sin(4 * chi) + c6 * Math.sin(6 * chi) + c8 * Math.sin(8 * chi);
      const lon = lon0 + Math.atan2(x, -sign * y) / D;
      return [((lon + 540) % 360) - 180, (sign * phi) / D];
    },
    // [lon, lat] → grid [x, y]. The far hemisphere runs off to infinity: held at 60° beyond the equator
    toRot(lon, lat) {
      const phi = Math.max(-60 * D, sign * lat * D), rho = k * tOf(phi), dl = (lon - lon0) * D;
      return [rho * Math.sin(dl), -sign * rho * Math.cos(dl)];
    },
    // km of the Earth per grid unit at (x, y), along x and y: the scale of the projection differs with the latitude
    kmPerUnit(x, y) {
      const rho = Math.hypot(x, y), chi = Math.PI / 2 - 2 * Math.atan(rho / k);
      const phi = chi + c2 * Math.sin(2 * chi) + c4 * Math.sin(4 * chi) + c6 * Math.sin(6 * chi) + c8 * Math.sin(8 * chi);
      const scale = rho > 0 ? rho / (A * mOf(phi)) : 1; // grid length per true length
      const km = unitMetres / 1000 / scale;
      return [km, km];
    },
  };
}
