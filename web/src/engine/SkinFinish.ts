/** Material details in undeformed space follow the skin through flexion
 * and contact IK. No extra shell, texture request or draw call. */
export const skinFinish = `
if (vRest.y > .685 && vRest.y < 1.025) {
  float waist = .991 - vRest.y - .072 * vRest.z;
  float hem = vRest.y - .697 - .115 * abs(vRest.x);
  float edge = min(waist, hem);
  float seam = abs(vRest.z + .013 - .046 * (.97 - vRest.y));
  float aa = max(fwidth(edge), .00065);
  vec3 fabric = mix(vec3(.065, .119, .169), vec3(.115, .205, .248),
    1.0 - smoothstep(.004, .011, seam));
  fabric *= 0.69 + .31 * smoothstep(.023, .026, waist);
  fabric *= .73 + .27 * smoothstep(.004, .007, hem);
  fabric += vec3(.09, .26, .26) * (1.0 - smoothstep(.0006, .0025, abs(hem - .010)));
  diffuseColor.rgb = mix(diffuseColor.rgb, fabric, smoothstep(-aa, aa, edge));
}
`;
