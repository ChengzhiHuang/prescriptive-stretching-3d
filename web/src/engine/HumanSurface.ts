import { BufferAttribute, BufferGeometry } from 'three';
import { preparedSurfaces } from './modelBytes';
import { shoulderCache } from './ShoulderBinding';
import { parseSurface, type SurfaceData } from './SurfaceData';

export interface HumanSurface {
  geometry: BufferGeometry;
  jointNames: string[];
  rings?: SurfaceData['rings'];
}

export async function loadHumanSurface(request: Promise<ArrayBuffer | null>): Promise<HumanSurface | null> {
  const source = await request;
  if (!source) return null;
  // Consume the decoded arrays exactly once. A new rig built from the
  // same input bytes must get pristine copies, even after a grip edit.
  const data = preparedSurfaces.get(source) ?? parseSurface(source);
  preparedSurfaces.delete(source);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(data.position, 3));
  geometry.setAttribute('normal', new BufferAttribute(data.normal, 3));
  geometry.setAttribute('skinIndex', new BufferAttribute(data.joints, 4));
  geometry.setAttribute('skinWeight', new BufferAttribute(data.weights, 4));
  geometry.setIndex(new BufferAttribute(data.indices, 1));
  geometry.morphTargetsRelative = true;
  if (data.poses && data.normals) {
    geometry.morphAttributes.position = data.poses.map((a) => new BufferAttribute(a, 3));
    geometry.morphAttributes.normal = data.normals.map((a) => new BufferAttribute(a, 3));
  }
  geometry.userData = data.extras ?? {};
  if (data.bindings) shoulderCache.set(geometry, data.bindings);
  return { geometry, jointNames: data.jointNames, rings: data.rings };
}
