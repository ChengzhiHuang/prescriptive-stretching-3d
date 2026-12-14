import type { Quaternion } from 'three';

// An outward-rotated, flexed thigh can cross the 180° shortest-arc
// boundary. Choose a consistent hemisphere about a flexed reference,
// otherwise the buttock abruptly changes sides mid-lunge.
export function hipSwing(q: Quaternion, t: number, out: Quaternion) {
  const sign = q.w - .84 * q.x < 0 ? -1 : 1;
  const sin = Math.hypot(q.x,q.y,q.z);
  if (sin < 1e-7) return out.identity();
  const angle = t * Math.atan2(sin, sign * q.w);
  const s = sign * Math.sin(angle) / sin;
  return out.set(q.x*s,q.y*s,q.z*s,Math.cos(angle));
}
