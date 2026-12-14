// The interlock must be observable in the posed surface, independently of
// the hand controller. Classify digits once, while the bind mesh is open.
import assert from 'node:assert/strict';
import { Matrix4, Vector3 } from 'three';
import { braceDistance } from './skinClearance.mjs';

export function measureInterlacedHands(rig, mesh, regions, scalp) {
  const { position, normal } = mesh.geometry.attributes;
  const point = new Vector3(), toHead = new Matrix4();
  const palms = { R: [], L: [] };
  const digits = new Map();
  const order = ['thumb', 'index', 'middle', 'ring', 'little']
    .flatMap(name => [name + 'R', name + 'L']);
  for (const key of order) digits.set(key, []);

  for (const side of ['R', 'L']) {
    const sign = side === 'R' ? 1 : -1;
    const wrist = 'wrist' + side;
    const bind = mesh.skeleton.boneInverses[mesh.skeleton.bones.indexOf(rig.joints[wrist])];
    for (const i of regions.get(wrist)) {
      const { x, y, z } = point.fromBufferAttribute(position, i).applyMatrix4(bind);
      if (y < -.025 && y > -.070 && Math.abs(z) < .035) palms[side].push(i);
      // Beyond the webs the open fingers are distinct in wrist-local z.
      if (y < -.080) {
        const digit = z > .020 ? 'index' : z > -.003 ? 'middle' : z > -.029 ? 'ring' : 'little';
        digits.get(digit + side).push(i);
      } else if (y < -.046 && z > .045 && x * sign > 0) {
        digits.get('thumb' + side).push(i);
      }
    }
  }

  const pairs = order.slice(1).map((key, i) => braceDistance(mesh, digits, key, [order[i]]));
  const thumbContact = pairs.shift();
  function contact() {
    toHead.copy(rig.joints.head.matrixWorld).invert().multiply(mesh.matrixWorld);
    let last = -Infinity;
    for (const [digit, vertices] of digits) {
      const sign = digit.endsWith('R') ? 1 : -1;
      let reach = -Infinity, height = 0, count = 0;
      for (const i of vertices) {
        mesh.getVertexPosition(i, point).applyMatrix4(toHead);
        reach = Math.max(reach, sign * point.x);
        if (Math.abs(point.x) < .006) {
          height += point.y;
          count++;
        }
      }
      assert(reach > (digit.startsWith('thumb') ? .004 : .010) && count,
        `suboccipitals ${digit} failed to cross the head midline`);
      height /= count;
      assert(height - last > .008, `suboccipitals ${digit} out of alternating order`);
      last = height;
    }
    // Each neighbouring finger pair must stay within 5 mm.
    // The independent IPC sweep tests for actual triangle intersections.
    return Math.max(...pairs.map(distance => distance()));
  }

  // Exercise both transitions, from the interlock to an ordinary grip and
  // back to the open hand. A stale skin edit would affect unrelated poses.
  const open = [position, normal].map(attr => attr.array.slice());
  for (let repeat = 0; repeat < 2; repeat++) {
    position.clearUpdateRanges();
    normal.clearUpdateRanges();
    rig.applyPose({ interlace: true });
    assert(position.updateRanges.length && normal.updateRanges.length, 'Missing interlock GPU update');
    for (const ids of digits.values()) {
      for (const i of ids) {
        assert(Math.abs(point.fromBufferAttribute(normal, i).lengthSq() - 1) < 1e-5,
          'Invalid interlaced finger normal');
      }
    }
    rig.applyPose({ grip: [.55, 0] });
    rig.applyPose({});
    for (const [j, attr] of [position, normal].entries()) {
      for (let i = 0; i < attr.array.length; i++) {
        assert(Math.abs(attr.array[i] - open[j][i]) < 1e-5, 'Open hand failed to restore after interlock');
      }
    }
  }
  return {
    rightPalm: () => scalp(palms.R),
    leftPalm: () => scalp(palms.L),
    thumbs: thumbContact,
    largestFingerGap: contact,
  };
}
