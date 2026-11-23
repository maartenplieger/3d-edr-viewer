// Derived parameter: cloud fraction (%) from air temperature and dew point temperature.
//
// The vapour pressure follows from the dew point (Magnus formula over water), the saturation vapour pressure from
// the temperature: over water above 0 °C, over ice below −23 °C and a quadratic mix in between, as in the ECMWF IFS,
// so cold ice clouds, which are saturated over ice at a relative humidity over water well below 100%, show too.
// The relative humidity RH then gives the cloud fraction with the Sundqvist scheme: no cloud up to a critical
// relative humidity RHc, overcast at saturation:  C = 1 − √((1 − RH) / (1 − RHc)).
//
// The relative humidity (the costly part) is computed once per loaded time, in the cube worker; the cloud fraction
// from it is cheap, so RHc can be changed in the view without loading again.

export const CLOUD_RH_CRITICAL = 80; // %

// Saturation vapour pressure (hPa) over water and over ice (Alduchov & Eskridge 1996), t in °C
const esWater = (t) => 6.1094 * Math.exp((17.625 * t) / (t + 243.04));
const esIce = (t) => 6.1121 * Math.exp((22.587 * t) / (t + 273.86));

/**
 * Relative humidity in % per grid point, over water or ice as the temperature says, from temperature and dew point
 * arrays (same unit: °C, or K when kelvin is true; kelvin null: K when the values look like it). Above 100% where
 * the air is supersaturated over ice. NaN where either has no data.
 */
export function relativeHumidity(temp, dew, { kelvin = null } = {}) {
  if (kelvin == null) {
    let n = 0;
    while (n < temp.length && !(temp[n] === temp[n])) n++;
    kelvin = temp[n] > 100; // no air is above 100 °C, nor below 100 K
  }
  const off = kelvin ? 273.15 : 0;
  const out = new Float32Array(temp.length);
  for (let n = 0; n < temp.length; n++) {
    const t = temp[n] - off, td = dew[n] - off;
    if (!(t === t && td === td)) { out[n] = NaN; continue; }
    const water = t >= 0 ? 1 : t <= -23 ? 0 : ((t + 23) / 23) ** 2; // the part saturating over water
    const es = water === 1 ? esWater(t) : water === 0 ? esIce(t) : water * esWater(t) + (1 - water) * esIce(t);
    out[n] = (100 * esWater(Math.min(td, t))) / es; // the dew point cannot be above the temperature
  }
  return out;
}

/** Cloud fraction in % from relative humidity in %, with the critical relative humidity rhCritical in %. */
export function cloudFromHumidity(rh, rhCritical = CLOUD_RH_CRITICAL) {
  const rc = Math.min(rhCritical, 99.9) / 100, span = 1 - rc;
  const out = new Float32Array(rh.length);
  for (let n = 0; n < rh.length; n++) {
    const r = rh[n] / 100;
    out[n] = r <= rc ? 0 : r >= 1 ? 100 : r === r ? 100 * (1 - Math.sqrt((1 - r) / span)) : NaN;
  }
  return out;
}

// Adds the derived fields asked by a load (opts.derive) to a loaded grid, when it does not have them yet:
// derive.rh = { t, td, out, kelvin } → grid.data[out] = relative humidity from grid.data[t] and grid.data[td]
export function addDerived(grid, derive) {
  const h = derive?.rh;
  if (h && !grid.data[h.out] && grid.data[h.t] && grid.data[h.td]) {
    grid.data[h.out] = relativeHumidity(grid.data[h.t], grid.data[h.td], { kelvin: h.kelvin });
  }
  return grid;
}
