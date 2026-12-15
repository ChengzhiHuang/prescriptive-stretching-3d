// Spatial dihedrals are independent of the temporal normal change. Two
// neighbouring faces can make a sharp ridge and keep it perfectly still.
import assert from 'node:assert/strict';

// Maximum convex and concave angle in degrees. Keep the original strict
// posterior shoulder threshold. A natural flexion crease can turn farther
// inward than the exposed cap or the outside of the buttock.
export const creaseLimits = {
  posteriorShoulder: [60, 60],
  shoulderCap: [60, 60],
  outerArm: [60, 60],
  axilla: [140, 155],
  seat: [65, 65],
  hipFront: [125, 155],
  groin: [140, 150],
  patella: [60, 60],
  kneeFold: [80, 110],
};

function regions(x, y, z) {
  const keys = [];
  if (x > 0.15 && x < 0.23 && y > 1.42 && z > -0.05 && z < 0.025) keys.push('posteriorShoulder');
  if (x > 0.125 && x < 0.25 && y > 1.38 && y < 1.46) keys.push('shoulderCap');
  if (x >= 0.189 && y >= 1.25 && y <= 1.38) keys.push('outerArm');
  if (x > 0.092 && x < 0.189 && y > 1.215 && y < 1.395 && Math.abs(z) < 0.075) keys.push('axilla');
  // Hip and knee faces come from the selected leg/pelvis patches in the
  // caller. Lowered arms and hands must not enter the hip measurements.
  if (y > 0.64 && y < 0.97) keys.push(x <= 0.04 ? 'groin' : z < -0.01 ? 'seat' : 'hipFront');
  if (y > 0.32 && y < 0.55) keys.push(z > 0.004 && y > 0.375 ? 'patella' : 'kneeFold');
  return keys;
}

const labels = Object.keys(creaseLimits).flatMap((name) => [name + 'R', name + 'L']);
const sides = ['convex', 'concave'];
const angle = (cosine) => (Math.acos(Math.max(-1, Math.min(1, cosine))) * 180) / Math.PI;

export function creaseStats() {
  return Object.fromEntries(labels.map((k) => [k, { convex: { cos: 1 }, concave: { cos: 1 } }]));
}

export function finishCreases(stats) {
  const failures = [];
  for (const key of labels) {
    const limits = creaseLimits[key.slice(0, -1)];
    for (const [k, name] of sides.entries()) {
      const record = stats[key][name];
      record.degrees = angle(record.cos);
      delete record.cos;
      if (!(record.degrees < limits[k])) failures.push(key + '.' + name);
    }
  }
  return failures;
}

// Inputs are XYZ offsets, including the offsets for the triangle normals.
// Pair reverse half-edges in the selected material patches only once.
export function creaseTracker(index, rest) {
  const group = Object.fromEntries(labels.map((k) => [k, []]));
  const links = new Map();
  for (let i = 0; i < index.length; i += 3)
    for (let j = 0; j < 3; j++) {
      const a = index[i + j],
        b = index[i + ((j + 1) % 3)],
        tip = index[i + ((j + 2) % 3)];
      const reverse = links.get(b * rest.length + a);
      if (reverse === undefined) {
        links.set(a * rest.length + b, i);
        continue;
      }
      links.delete(b * rest.length + a);
      const x = 0.5 * (rest[a] + rest[b]),
        y = 0.5 * (rest[a + 1] + rest[b + 1]),
        z = 0.5 * (rest[a + 2] + rest[b + 2]);
      for (const name of regions(Math.abs(x), y, z)) {
        group[name + (x < 0 ? 'R' : 'L')].push(reverse, i, a, b, tip);
      }
    }
  const coverage = {};
  const bands = labels.map((key) => {
    const edges = Uint32Array.from(group[key]);
    coverage[key] = edges.length / 5;
    assert.ok(coverage[key] >= 5, 'Missing dihedral coverage for ' + key);
    return { key, edges };
  });
  function sample(xyz, normals, stats, path, step, breath) {
    for (const { key, edges } of bands) {
      const { convex, concave } = stats[key];
      for (let j = 0; j < edges.length; j += 5) {
        const f = edges[j],
          g = edges[j + 1];
        const dot = normals[f] * normals[g] + normals[f + 1] * normals[g + 1] + normals[f + 2] * normals[g + 2];
        if (dot >= convex.cos && dot >= concave.cos) continue;
        const a = edges[j + 2],
          b = edges[j + 3],
          tip = edges[j + 4];
        const at =
          normals[f] * (xyz[a] - xyz[tip]) +
          normals[f + 1] * (xyz[a + 1] - xyz[tip + 1]) +
          normals[f + 2] * (xyz[a + 2] - xyz[tip + 2]);
        const peak = at >= 0 ? convex : concave;
        if (dot >= peak.cos) continue;
        peak.cos = dot;
        peak.path = path;
        peak.step = step;
        peak.breath = breath;
        peak.bindMM = [0, 1, 2].map((k) => Math.round(500 * (rest[a + k] + rest[b + k])));
      }
    }
  }
  return { sample, coverage };
}
