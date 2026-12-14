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
