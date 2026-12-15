import { MathUtils, Vector3, type BufferGeometry } from 'three';
import type { SkinRings } from './SkinRings';
import { CreaseAngle } from './CreaseAngle';
import { shoulderFields, type ShoulderBinding, type ShoulderPair } from './SurfacePack';

const { smoothstep } = MathUtils;

export { shoulderFields, type ShoulderBinding, type ShoulderPair };
export const shoulderCache = new WeakMap<BufferGeometry, ShoulderPair>();

/** Build the same rest-space stencil for raw GLBs and production assets.
 * Nothing here depends on joint angles, breathing, contacts or the camera. */
export function buildShoulderBinding(geometry: BufferGeometry, rings: SkinRings, sign: number): ShoulderBinding {
  const vertices: number[] = [], blend: number[] = [], distancePower: number[] = [];
  const wallFade: number[] = [], outer: number[] = [], baseMask: number[] = [];
  const armFade: number[] = [], axilla: number[] = [], slide: number[] = [], axillary: number[] = [];
  const ring: number[] = [], capFaces: number[] = [], cap: number[] = [], front: number[] = [];
  const posteriorEdges: number[] = [], hinges: number[] = [];
  const bends = new CreaseAngle(hinges);
  const p = new Vector3(), v = new Vector3();
  const { position } = geometry.attributes;
  const occupied = new Set<number>();
  for (const { vertices } of geometry.userData.folds ?? []) {
    for (let i = 0; i < vertices.length; i += 2) occupied.add(vertices[i]);
  }
  // The lower boundary is above the elbow's most proximal corrective.
  // Include the two opposing axillary walls, even when the arm is down.
  for (let i = 0; i < position.count; i++) {
    const x = sign * position.getX(i), y = position.getY(i);
    const weight = smoothstep(x, .06, .12) * smoothstep(y, 1.233, 1.27) * (1 - smoothstep(y, 1.444, 1.475));
    // For a cross-body reach also include the opposing chest wall.
    // Leave the elbow's corrective and both support points independent.
    const chest = x > .004 && x < .151 && y > 1.10 && y < 1.46 && !occupied.has(i);
    if (!weight && !chest) continue;
    const medial = 1 - smoothstep(x, .099, .16);
    wallFade.push(smoothstep(x, .004, .059) * smoothstep(y, 1.10, 1.175) *
      (1 - smoothstep(y, 1.305 + .071 * medial, 1.39 + .06 * medial)));
    armFade.push(smoothstep(y, 1.233, 1.27));
    vertices.push(i);
    blend.push(weight);
    outer.push(smoothstep(x, .145, .205));
    baseMask.push(smoothstep(x, .065, .123) * smoothstep(y, 1.25, 1.34) * (1 - smoothstep(y, 1.438, 1.475)));
    // At the posterior acromion the mesh has long, narrow triangles.
    // Equal weighting across their diagonals avoids a sharp ridge. Keep
    // length weighting on the fine axillary folds to preserve the crease.
    const rear = smoothstep(y, 1.375, 1.425) * (1 - smoothstep(position.getZ(i), .015, .035));
    distancePower.push(-1.75 * (1 - rear));
    axilla.push(smoothstep(1.41 - y, 0, .095));
  }

  const local = new Int32Array(position.count).fill(-1);
  vertices.forEach((id, i) => local[id] = i);

  for (const id of vertices) {
    const x = sign * position.getX(id), y = position.getY(id), z = position.getZ(id);
    // Move the facing chest wall along with the arm. A narrow band across
    // the compressed pectoral sheet can turn its triangles inside out.
    axillary.push((1 - smoothstep(x, .163, .208)) *
      (1 - smoothstep(Math.abs(y - 1.291), .022, .088)) *
      (1 - smoothstep(Math.abs(z), .022, .048)));
    slide.push(smoothstep(x, .033, .142) * smoothstep(y, 1.18, 1.275) * (1 - smoothstep(y, 1.448, 1.473)));
    const shape = smoothstep(x, .12, .176) * smoothstep(y, 1.208, 1.253);
    if (shape) {
      const index = cap.length;
      cap.push(3 * local[id], 0, shape, 0);
      for (let j = rings.offsets[id]; j < rings.offsets[id + 1]; j += 2) {
        const other = local[rings.ids[j]];
        if (other >= 0) cap.push(3 * other);
      }
      const n = cap.length - index - 4;
      if (n) cap[index + 1] = n;
      else cap.length = index;
    }
    const weight = smoothstep(x, .15, .2) * smoothstep(y, 1.298, 1.344)
      * (1 - smoothstep(y, 1.383, 1.438)) * smoothstep(z, -.012, .042);
    if (!weight) continue;
    const row = front.length;
    front.push(3 * local[id], weight, 0);
    for (let j = rings.offsets[id]; j < rings.offsets[id + 1]; j += 2) {
      const other = local[rings.ids[j]];
      if (other >= 0) front.push(3 * other);
    }
    const count = front.length - row - 3;
    if (count) front[row + 2] = count;
    else front.length = row;
  }

  // Pair oriented half-edges on the exposed cap, excluding the natural
  // crease on the inside of the axilla. Keep winding order for the normals.
  const links = new Map<number, number>();
  const indices = geometry.index!.array;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2];
    if (local[a] < 0 || local[b] < 0 || local[c] < 0) continue;
    for (let j = 0; j < 3; j++) {
      const l = indices[i + j], r = indices[i + (j + 1) % 3], tip = indices[i + (j + 2) % 3];
      const x = sign * (position.getX(l) + position.getX(r)) / 2;
      const y = (position.getY(l) + position.getY(r)) / 2;
      const z = (position.getZ(l) + position.getZ(r)) / 2;
      // The posterior axillary fold spans the boundary between the moving
      // upper arm and the chest. Store one copy of each edge in that band.
      if (l < r && x > .11 && x < .20 && y > 1.24 && y < 1.36 && z < .01) {
        const rest = p.fromBufferAttribute(position, l).distanceTo(v.fromBufferAttribute(position, r));
        posteriorEdges.push(3 * local[l], 3 * local[r], rest);
      }
      const anterior = x > .17 && y > 1.298 && z > .02;
      // The acromion rolls over the medial rim when returning from a
      // supported reach. Continue the bend constraint across that rim,
      // above the axillary crease, on both the chest and back faces.
      const acromion = x > .122 && y > 1.375;
      const outer = acromion || (x >= .161 && y >= 1.25 && (y >= 1.40 || x >= .189 || anterior));
      const armpit = x > .11 && y > 1.25 && y < 1.38 && Math.abs(z) < .055;
      if (!outer && !armpit) continue;
      const wing = links.get(local[r] + local[l] * vertices.length);
      if (wing === undefined) links.set(local[l] + local[r] * vertices.length, local[tip]);
      else bends.add(local[l], local[r], local[tip], wing,
        outer ? (acromion && x < .161 ? 53 : 48) : (x > .176 ? 57 : 133));
    }
    const x = (position.getX(a) + position.getX(b) + position.getX(c)) / 3;
    const y = (position.getY(a) + position.getY(b) + position.getY(c)) / 3;
    if (sign * x > .117 && y > 1.302) capFaces.push(3 * local[a], 3 * local[b], 3 * local[c]);
  }

  // Sample an ellipse at the bind mesh's deltoid insertion. Equal angular
  // spacing avoids bias toward the densely triangulated inner arm.
  const samples = 28;
  for (let j = 0; j < samples; j++) {
    const angle = 2 * Math.PI * j / samples;
    p.set(sign * (.204 + .043 * Math.cos(angle)), 1.301, .05 * Math.sin(angle));
    let min = Infinity, best = 0;
    for (let i = 0; i < vertices.length; i++) {
      const d = v.fromBufferAttribute(position, vertices[i]).distanceToSquared(p);
      if (d < min) { min = d; best = i; }
    }
    ring.push(3 * best);
  }

  const lists = { vertices, blend, distancePower, wallFade, outer, baseMask, armFade, axilla,
    slide, axillary, ring, capFaces, cap, front, posteriorEdges, hinges };
  const result = {} as ShoulderBinding;
  for (const key of shoulderFields) result[key] = new Float64Array(lists[key]);
  return result;
}
