import { MathUtils, Vector3 } from 'three';

const ramp = MathUtils.smoothstep;
const cosYaw = .70, sinYaw = Math.sqrt(1 - cosYaw * cosYaw);
const wristOffset = 89, wristDepth = 34;
const tangent = new Vector3(), bitangent = new Vector3();

/**
 * #4 has a fixed grip relative to the head throughout the exercise. The authored
 * wrist frames are 89 mm either side of the midline and staggered by half the
 * finger pitch. Work in millimetres and mirror the right hand for the left.
 * s measures length along the open hand, t runs across the metacarpals.
 */
function shape(p: Vector3, side: number): Vector3 {
  const x = side * p.x * 1000, s = -p.y * 1000, t = p.z * 1000;
  if (s <= 25) return p;
  const height = 64 - 7 * side;
  let across = -wristOffset + cosYaw * x + sinYaw * s;
  let up = height - t;
  let depth = -wristDepth + sinYaw * x - cosYaw * s;

  // Open the webs progressively. Blending the four axes across each web
  // keeps its connecting triangles intact as the digits spread apart.
  const reach = Math.max(s - 74, 0);
  const web = 5 - 4.3 * ramp(s, 75, 86);
  const radial = ramp(t, 20 - web, 20 + web);
  const center = ramp(t, -3 - web, -3 + web);
  const ulnar = ramp(t, -24 - .22 * reach - web, -24 - .22 * reach + web);
  const width = .78 + .085 * ramp(s, 90, 109);
  const index = -36 - width * (t - 32.8 - Math.min(11, .30 * reach));
  const middle = -8 - width * (t - 7);
  const ring = 20 - (width + .045) * (t + 13 + Math.min(.25 * reach, 10));
  const little = 46.8 - 1.05 * (t + 34 + Math.min(.37 * reach, 9));
  const spread = little + (ring - little) * ulnar + (middle - ring) * center + (index - middle) * radial;

  // Curve the palm around the occiput. Each proximal phalanx crosses the
  // midline, then the distal pad hooks over the other hand's knuckles.
  const pad = x + 17 - .003 * reach ** 2;
  const u = s - 97 + ramp(s, 51, 106) * 7 + ramp(s, 65, 99) * (1 - ulnar) * 10;
  const arc = -88 + .0064 * Math.min(u, 0) ** 2 - 16 * ramp(u, -9, 16) + 8 * ramp(u, 16, 38);
  const bend = ramp(s, 25, 76);
  across += (u - .006 * pad * Math.min(0, u) - across) * bend;
  depth += (arc + .94 * pad - depth) * bend;
  up += (height + spread - up) * ramp(s, 49, 82);

  // The thumb has its own oblique axis. Rotate its pad toward the other
  // thumb, below the index fingers. Both ends of the web stay continuous.
  const thumb = ramp(x, -14, 9) * ramp(t, 23, 45) * ramp(s, 25, 52) * (1 - ramp(s, 68, 74));
  if (thumb > 0) {
    const along = .69 * s + .724 * t, lateral = .69 * t - .724 * s;
    const d = x - (.39 * along - 12);
    const f = ramp(along, 44, 90);
    const twist = .97 * ramp(along, 62, 91);
    const sn = Math.sin(twist), cs = Math.cos(twist);
    across += (1.15 * (along - 91) + .42 * d - across) * thumb;
    up += (height - 46 - 18 * f - 1.03 * lateral * cs - .9 * d * sn + .05 * side * f - up) * thumb;
    depth += (-62 - 14 * f + .96 * d * cs - 1.03 * lateral * sn + side * 3 * f - depth) * thumb;
  }

  // Return to the wrist frame, including its seven-degree tilt. Leave
  // the proximal wrist unchanged so the forearm fold can still articulate.
  const dx = across + wristOffset, dz = depth + wristDepth;
  const py = (-sinYaw * dx + cosYaw * dz) * .001, pz = (height - up) * .001;
  const tilt = .122173 * ramp(s, 25, 57);
  const c = Math.cos(tilt), f = Math.sin(tilt);
  return p.set(side * (cosYaw * dx + sinYaw * dz) * .001, c * py - f * pz, c * pz + f * py);
}

/** Transform a wrist-local point in place. inward is +1 on the right and -1 on the left. */
export function interlaceFinger(p: Vector3, inward: number, normal?: Vector3): Vector3 {
  if (!normal || p.y >= -.025) return shape(p, inward);
  // Transform the tangent plane with the same nonlinear map as the skin.
  // HandSurface evaluates this only on entering the grip, never per frame.
  if (Math.abs(normal.x) < .8) tangent.set(1, 0, 0);
  else tangent.set(0, 1, 0);
  tangent.cross(normal).normalize();
  bitangent.crossVectors(normal, tangent);
  const step = .00001;
  shape(tangent.multiplyScalar(step).add(p), inward);
  shape(bitangent.multiplyScalar(step).add(p), inward);
  shape(p, inward);
  normal.crossVectors(tangent.sub(p), bitangent.sub(p)).normalize();
  return p;
}
