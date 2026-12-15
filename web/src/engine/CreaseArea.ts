import type { BufferAttribute, InterleavedBufferAttribute } from 'three';

/** Protect the narrow triangles of a loaded crease. The gradient of twice
 * the area is each opposite edge crossed with the face normal. The
 * correction stays in the triangle plane, sharing strain among the three
 * corners without opening a seam or moving the fixed patch boundary. */
export class CreaseArea {
  private readonly mobility: number[] = [];
  private readonly limits: number[] = [];

  add(position: BufferAttribute | InterleavedBufferAttribute, vertices: number[], a: number, b: number, c: number) {
    const i = vertices[a], j = vertices[b], k = vertices[c];
    const y = position.getY(i);
    if (y < .38 || (y > .56 && y < .7) || (y > .95 && y < 1.04)) return;
    // Preserve the loaded thigh side of the hip crease. Fade mobility
    // towards the abdomen so the correction does not pinch the interior.
    for (let corner = 0; corner < 3; corner++) {
      const v = corner === 0 ? a : corner === 1 ? b : c;
      if (this.mobility[v] !== undefined) continue;
      const h = position.getY(vertices[v]);
      this.mobility[v] = h < .70 ? 1 : Math.max(.005, Math.min(1, (h - .805) / .021));
    }
    const x = position.getX(i), z = position.getZ(i);
    const ux = position.getX(j) - x, uy = position.getY(j) - y, uz = position.getZ(j) - z;
    const vx = position.getX(k) - x, vy = position.getY(k) - y, vz = position.getZ(k) - z;
    const nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
    this.limits.push(3*a, 3*b, 3*c, .07 ** 2 * (nx*nx + ny*ny + nz*nz));
  }

  solve(points: Float64Array) {
    // Revisit a shared edge only if at least one face needed a projection.
    if (this.project(points)) this.project(points);
  }

  private project(points: Float64Array) {
    const data = this.limits;
    let changed = false;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i], b = data[i+1], c = data[i+2];
      const ux = points[b]-points[a], uy = points[b+1]-points[a+1], uz = points[b+2]-points[a+2];
      const vx = points[c]-points[a], vy = points[c+1]-points[a+1], vz = points[c+2]-points[a+2];
      const nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
      const area2 = nx*nx + ny*ny + nz*nz;
      if (area2 >= data[i+3] || area2 < 1e-24) continue;
      changed = true;
      const wa = this.mobility[a/3], wb = this.mobility[b/3], wc = this.mobility[c/3];
      const norm = wa * ((ux-vx)**2 + (uy-vy)**2 + (uz-vz)**2)
        + wb * (vx*vx + vy*vy + vz*vz) + wc * (ux*ux + uy*uy + uz*uz);
      const step = (Math.sqrt(data[i+3] / area2) - 1) / norm;
      const bx = step*(vy*nz - vz*ny), by = step*(vz*nx - vx*nz), bz = step*(vx*ny - vy*nx);
      const cx = step*(uz*ny - uy*nz), cy = step*(ux*nz - uz*nx), cz = step*(uy*nx - ux*ny);
      points[a] -= wa*(bx + cx); points[a+1] -= wa*(by + cy); points[a+2] -= wa*(bz + cz);
      points[b] += wb*bx; points[b+1] += wb*by; points[b+2] += wb*bz;
      points[c] += wc*cx; points[c+1] += wc*cy; points[c+2] += wc*cz;
    }
    return changed;
  }
}
