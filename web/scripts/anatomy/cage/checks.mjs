function determinant(x, a, b, c, d) {
  const i = a * 3, j = b * 3, k = c * 3, l = d * 3;
  const bx = x[j] - x[i], by = x[j + 1] - x[i + 1], bz = x[j + 2] - x[i + 2];
  const cx = x[k] - x[i], cy = x[k + 1] - x[i + 1], cz = x[k + 2] - x[i + 2];
  const dx = x[l] - x[i], dy = x[l + 1] - x[i + 1], dz = x[l + 2] - x[i + 2];
  return bx * (cy * dz - cz * dy) + by * (cz * dx - cx * dz) + bz * (cx * dy - cy * dx);
}

export function topology(cage, split) {
  const cells = [...cage.tetrahedra];
  const points = new Float64Array(cage.positions.length + (split ? 3 : 0));
  points.set(cage.rest);
  if (split) {
    const a = 7418, b = 24064, m = cage.positions.length / 3;
    for (let k = 0; k < 3; ++k) points[3 * m + k] = (points[3 * a + k] + points[3 * b + k]) * .5;
    for (let i = 0; i < cage.tetrahedra.length; i += 4) {
      const cell = cells.slice(i, i + 4);
      if (!cell.includes(a) || !cell.includes(b)) continue;
      cells[i + cell.indexOf(a)] = m;
      cell[cell.indexOf(b)] = m;
      cells.push(...cell);
    }
    if (cells.length !== cage.tetrahedra.length + 16) throw Error('Unexpected adaptive edge star');
  }
  const rest = new Float64Array(cells.length / 4);
  for (let i = 0; i < cells.length; i += 4) {
    rest[i / 4] = determinant(points, cells[i], cells[i+1], cells[i+2], cells[i+3]);
    if (!(rest[i / 4] > 0)) throw Error('Invalid rest cell ' + i / 4);
  }
  return { cells: new Uint16Array(cells), rest, points };
}

export function check(cage, shape, name) {
  const { cells, rest, points } = shape;
  points.set(cage.positions);
  if (cage.midpoint) points.set(cage.midpoint, cage.positions.length);
  let minimum = Infinity;
  for (let i = 0; i < cells.length; i += 4) {
    const j = determinant(points, cells[i], cells[i+1], cells[i+2], cells[i+3]) / rest[i / 4];
    if (!(j > 0 && Number.isFinite(j))) throw Error(name + ' invalid cell ' + i / 4);
    minimum = Math.min(minimum, j);
  }
  return minimum;
}

// A group can gain or lose bulk without any individual cell inverting.
// Compare the same tissue on both strokes. Sum signed volumes before
// taking the ratio, so a tiny crease cell cannot dominate a joint.
// Values are lower/upper ratios to rest and maximum change per 1% of
// motion. The axilla is also part of the larger shoulder envelope.
const volumeLimits = {
  shoulder: [.80, 1.45, .04],
  axilla: [.75, 1.70, .04],
  hip: [.45, 1.10, .025],
  knee: [.48, 1.10, .01],
};

export function jointVolumes(regular, split) {
  const groups = new Map();
  const results = {};
  for (const shape of [regular, split]) {
    const { cells, points, rest } = shape;
    const areas = {};
    for (const name of Object.keys(volumeLimits)) {
      for (const side of ['R','L']) {
        const key = name + side;
        results[key] ??= { min: Infinity, max: 0, maxChange: 0 };
        areas[key] = { key, offsets: [], rest: 0, limits: volumeLimits[name] };
      }
    }
    for (let i = 0; i < cells.length; i += 4) {
      let x = 0, y = 0, z = 0;
      for (let j = i; j < i + 4; ++j) {
        x += points[3 * cells[j]] * .25;
        y += points[3 * cells[j] + 1] * .25;
        z += points[3 * cells[j] + 2] * .25;
      }
      const side = x < 0 ? 'R' : 'L';
      const add = name => {
        const area = areas[name + side];
        area.offsets.push(i);
        area.rest += rest[i / 4];
      };
      x = Math.abs(x);
      if (x > .092 && y > 1.17 && y < 1.46) {
        add('shoulder');
        if (x < .186 && y > 1.215 && y < 1.395 && Math.abs(z) < .075) add('axilla');
      }
      if (x < .155 && y >= .63 && y < 1.06) add('hip');
      if (y > .37 && y < .56) add('knee');
    }
    for (const area of Object.values(areas)) {
      if (!(area.rest > 0)) throw Error('Missing cells at ' + area.key);
      area.offsets = Uint32Array.from(area.offsets);
    }
    groups.set(shape, Object.values(areas));
  }
  const previous = {};
  const motions = new Set();
  let frames = 0, intervals = 0;
  function sample(shape, label, breath, steps) {
    const [id, path, step] = label.split('/');
    const start = Number(step) === 0;
    if (!path || !Number.isInteger(Number(step))) throw Error('Missing motion label ' + label);
    motions.add(Number(id));
    frames++;
    if (!start) intervals++;
    const { cells, points } = shape;
    for (const { key, offsets, rest, limits } of groups.get(shape)) {
      let sum = 0;
      for (let j = 0; j < offsets.length; j++) {
        const i = offsets[j];
        sum += determinant(points, cells[i], cells[i+1], cells[i+2], cells[i+3]);
      }
      const ratio = sum / rest;
      const delta = start ? 0 : Math.abs(ratio - previous[key]) * steps / 100;
      previous[key] = ratio;
      if (!(ratio >= limits[0] && ratio <= limits[1] && delta <= limits[2])) {
        throw Error(label + ' ' + key + ' volume ratio ' + ratio + ', change per 1% ' + delta);
      }
      const row = results[key];
      if (ratio < row.min) { row.min = ratio; row.minAt = { label, breath, steps }; }
      if (ratio > row.max) { row.max = ratio; row.maxAt = { label, breath, steps }; }
      if (delta > row.maxChange) { row.maxChange = delta; row.changeAt = { label, breath, steps }; }
    }
  }
  function report() {
    if (motions.size !== 40 || !intervals) throw Error('Incomplete joint volume sweep');
    return { motions: motions.size, frames, intervals, limits: volumeLimits, results };
  }
  return { sample, report };
}

// A positive volume alone does not catch an unnecessary collapse in a
// distant limb when one local crease forces a retry. Select the same rest
// material throughout the motion, independently of vertex or cell order.
const retryLimits = {
  13: { handR: .0005, handL: .005, shoulderL: .005 },
  27: { handR: .005, handL: .00025, shoulderR: .005, shoulderL: .005 },
  29: { shoulderR: .005, shoulderL: .005 },
};

export function retryMargins(regular, split) {
  const regions = new Map();
  for (const shape of [regular, split]) {
    const area = { handL: [], handR: [], shoulderL: [], shoulderR: [] };
    const { cells, points } = shape;
    // Call immediately after topology(), before points is used as scratch.
    for (let i = 0; i < cells.length; i += 4) {
      let x = 0, y = 0;
      for (let j = i; j < i + 4; ++j) {
        x += points[3 * cells[j]] * .25;
        y += points[3 * cells[j] + 1] * .25;
      }
      const side = x < 0 ? 'R' : 'L';
      if (Math.abs(x) > .155 && y > .70 && y < .86) area['hand' + side].push(i);
      if (Math.abs(x) > .093 && y > 1.20 && y < 1.48) area['shoulder' + side].push(i);
    }
    for (const [name, offsets] of Object.entries(area)) {
      if (!offsets.length) throw Error('Missing volume region ' + name);
    }
    regions.set(shape, area);
  }
  const results = {};
  function sample(shape, label) {
    const id = Number.parseInt(label, 10);
    const limits = retryLimits[id];
    if (!limits) return;
    const { cells, rest, points } = shape;
    const row = results[id] ??= { frames: 0, regions: {} };
    row.frames++;
    for (const [name, offsets] of Object.entries(regions.get(shape))) {
      const region = row.regions[name] ??= {
        minimum: Infinity, belowOneThousandth: 0, checks: 0, limit: limits[name] ?? 0,
      };
      region.checks += offsets.length;
      for (const i of offsets) {
        const ratio = determinant(points, cells[i], cells[i+1], cells[i+2], cells[i+3]) / rest[i / 4];
        if (!(ratio > region.limit)) {
          throw Error(label + ' ' + name + ' volume ratio ' + ratio + ' <= ' + region.limit);
        }
        if (ratio < .001) region.belowOneThousandth++;
        if (ratio < region.minimum) {
          region.minimum = ratio;
          region.at = label;
        }
      }
    }
  }
  function report() {
    for (const id of Object.keys(retryLimits)) {
      if (!results[id]?.frames) throw Error('Missing pressure samples for ' + id);
    }
    return results;
  }
  return { sample, report };
}
