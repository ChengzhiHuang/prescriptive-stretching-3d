// Offline only. Input positions use the same unit in both meshes (metres).
// Binary layout documented in partition.py. No projection to the nearest skin.
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <numeric>
#include <unordered_map>
#include <vector>
using namespace std;
using I = int32_t;
using Tri = array<I, 3>;
using Tet = array<I, 4>;
using W = array<double, 4>;
struct Vec {
    double x, y, z;
    double at(int k) const { return k == 0 ? x : k == 1 ? y : z; }
    Vec operator-(Vec p) const { return {x - p.x, y - p.y, z - p.z}; }
    Vec operator+(Vec p) const { return {x + p.x, y + p.y, z + p.z}; }
    Vec operator*(double c) const { return {c * x, c * y, c * z}; }
    double dot(Vec p) const { return p.x * x + p.y * y + p.z * z; }
    Vec cross(Vec p) const { return {y * p.z - z * p.y, z * p.x - x * p.z, x * p.y - y * p.x}; }
};
struct Box {
    Vec lo, hi;
    void add(Vec p) {
        lo = {min(lo.x, p.x), min(lo.y, p.y), min(lo.z, p.z)};
        hi = {max(hi.x, p.x), max(hi.y, p.y), max(hi.z, p.z)};
    }
    bool overlap(const Box &b) const {
        return lo.x <= b.hi.x && lo.y <= b.hi.y && lo.z <= b.hi.z && hi.x >= b.lo.x && hi.y >= b.lo.y &&
               hi.z >= b.lo.z;
    }
};
struct Cell {
    Vec p, axis[3];
    Box box;
    W weights(Vec x) const {
        x = x - p;
        double a = x.dot(axis[0]), b = x.dot(axis[1]), c = x.dot(axis[2]);
        W h{1 - a - b - c, a, b, c};
        for (double &v : h)
            if (abs(v) < 1e-12)
                v = 0;
        return h;
    }
};
struct Node {
    Box box;
    I l, r, start, count;
};
struct Vertex {
    W w;
    double u, v; // original triangle barycentrics (1-u-v,u,v)
    Vertex cut(Vertex q, I k) const {
        double t = w[k] / (w[k] - q.w[k]), a = 1 - t;
        Vertex r;
        for (int i = 0; i < 4; i++)
            r.w[i] = w[i] * a + q.w[i] * t;
        r.w[k] = 0;
        r.u = u * a + q.u * t;
        r.v = v * a + q.v * t;
        return r;
    }
};
// Bind a shared intersection once. The key uses exact source features, not
// rounded coordinates. It is independent of adjacent-cell or face ordering.
using Key = array<I, 7>;
struct Hash {
    size_t operator()(const Key &a) const {
        uint64_t h = 0xcbf29ce484222325ULL;
        for (I i : a)
            h = (h ^ uint32_t(i)) * 1099511628211ULL;
        return h ^ (h >> 31);
    }
};
struct Cutter {
    vector<Vec> points, skin;
    vector<Tri> src, out;
    vector<Tet> cells;
    vector<Cell> data;
    vector<Node> tree;
    vector<I> order, vt, orig, slot;
    vector<W> bary;
    vector<array<double, 2>> uv;
    vector<double> fraction;
    unordered_map<Key, I, Hash> known;
    I build(I a, I b) {
        Box box = data[order[a]].box;
        for (int i = a + 1; i < b; i++) {
            auto &t = data[order[i]].box;
            box.add(t.lo);
            box.add(t.hi);
        }
        I id = tree.size();
        tree.push_back({box, -1, -1, a, b - a});
        if (b - a <= 6)
            return id;
        Vec d = box.hi - box.lo;
        I k = d.x > d.y ? 0 : 1;
        if (d.z > d.at(k))
            k = 2;
        I m = (a + b) / 2;
        auto center = [&](int j) {
            const Box &q = data[j].box;
            return q.lo.at(k) + q.hi.at(k);
        };
        nth_element(order.begin() + a, order.begin() + m, order.begin() + b,
                    [&](int i, int j) { return center(i) < center(j); });
        I l = build(a, m), r = build(m, b);
        tree[id].l = l;
        tree[id].r = r;
        return id;
    }
    void init() {
        for (Tet t : cells) {
            Vec p = skin.at(t[0]), a = skin.at(t[1]) - p, b = skin.at(t[2]) - p, c = skin.at(t[3]) - p;
            double det = a.dot(b.cross(c));
            if (!isfinite(det) || abs(det) < 1e-27)
                throw runtime_error("zero tetrahedron");
            Box box{p, p};
            for (I i : t)
                box.add(skin[i]);
            data.push_back(
                {p, {b.cross(c) * (1 / det), c.cross(a) * (1 / det), a.cross(b) * (1 / det)}, box});
        }
        order.resize(cells.size());
        iota(order.begin(), order.end(), 0);
        build(0, order.size());
        known.reserve(points.size() * 3);
        fraction.assign(src.size(), 0);
    }
    I bind(I f, I c, Vertex a) {
        Key key;
        key.fill(-1);
        int m = 0, n = 0;
        const double sw[] = {1 - a.u - a.v, a.u, a.v};
        for (int j = 0; j < 3; ++j)
            if (sw[j] > 1.e-11)
                key[m++] = src[f][j];
        sort(key.begin(), key.begin() + m);
        double scale = 0;
        for (int j = 0; j < 4; ++j) {
            if (a.w[j] > 1.e-11) {
                key[3 + n++] = cells[c][j];
                scale += a.w[j];
            } else
                a.w[j] = 0;
        }
        sort(key.begin() + 3, key.begin() + 3 + n);
        if (m == 1)
            fill(key.begin() + 3, key.end(), -1);
        else if (n == 1)
            fill(key.begin(), key.begin() + 3, -1);
        if (m + n > 5 || m == 0 || n == 0)
            throw runtime_error("unexpected clipped vertex");
        auto [it, fresh] = known.try_emplace(key, I(bary.size()));
        if (fresh) {
            for (double &w : a.w)
                w /= scale;
            vt.push_back(c);
            bary.push_back(a.w);
            uv.push_back({a.u, a.v});
            slot.push_back(f);
        }
        return it->second;
    }
    static double area(const Vertex &a, const Vertex &b, const Vertex &c) {
        return (b.u - a.u) * (c.v - a.v) - (c.u - a.u) * (b.v - a.v);
    }
    void clip(I c, I f) {
        const Cell &cell = data[c];
        const Tri &face = src[f];
        Vertex p[2][12];
        int n = 3;
        for (int i = 0; i < 3; i++)
            p[0][i] = {cell.weights(points[face[i]]), double(i == 1), double(i == 2)};
        if (!(p[0][0].w[0] >= 0 || p[0][1].w[0] >= 0 || p[0][2].w[0] >= 0))
            return;
        Vertex *a = p[0], *b = p[1];
        for (int k = 0; k < 4; k++) {
            int count = 0;
            for (int i = 0, j = n - 1; i < n; j = i++) {
                double x = a[j].w[k], y = a[i].w[k];
                if ((x < 0 && y > 0) || (y < 0 && x > 0))
                    b[count++] = a[j].cut(a[i], k);
                if (y >= 0)
                    b[count++] = a[i];
            }
            if (count < 3)
                return;
            n = count;
            swap(a, b);
        }
        // Largest minimum triangle in the fan; no random perturbations.
        int pivot = 0;
        double best = -1;
        for (int i = 0; i < n; i++) {
            double worst = 1;
            for (int j = 1; j + 1 < n; j++)
                worst = min(worst, area(a[i], a[(i + j) % n], a[(i + j + 1) % n]));
            if (worst > best) {
                best = worst;
                pivot = i;
            }
        }
        I idx[12];
        fill(idx, idx + n, -1);
        auto vertex = [&](int i) {
            if (idx[i] < 0)
                idx[i] = bind(f, c, a[i]);
            return idx[i];
        };
        for (int j = 1; j + 1 < n; j++) {
            int s = (pivot + j) % n, t = (pivot + j + 1) % n;
            double ar = area(a[pivot], a[s], a[t]);
            if (ar <= 1e-18)
                continue;
            Tri tri{vertex(pivot), vertex(s), vertex(t)};
            if (tri[0] == tri[1] || tri[1] == tri[2] || tri[2] == tri[0])
                continue;
            out.push_back(tri);
            orig.push_back(f);
            fraction[f] += ar;
        }
    }
    void traverse(I id, I f, const Box &box) {
        auto &t = tree[id];
        if (!t.box.overlap(box))
            return;
        if (t.l >= 0) {
            traverse(t.l, f, box);
            traverse(t.r, f, box);
        } else
            for (int i = t.start; i < t.start + t.count; i++)
                if (data[order[i]].box.overlap(box))
                    clip(order[i], f);
    }
    void run() {
        init();
        for (I i = 0; i < I(src.size()); i++) {
            auto a = src[i];
            Box box{points.at(a[0]), points.at(a[0])};
            box.add(points.at(a[1]));
            box.add(points.at(a[2]));
            traverse(0, i, box);
        }
    }
};
int main(int argc, char **argv) {
    if (argc != 3)
        return 2;
    ifstream in(argv[1], ios::binary);
    in.exceptions(ios::failbit | ios::badbit);
    auto read = [&](auto &v) { in.read((char *)v.data(), v.size() * sizeof(v[0])); };
    Cutter c;
    array<I, 4> h;
    read(h);
    c.points.resize(h[0]);
    c.src.resize(h[1]);
    c.skin.resize(h[2]);
    c.cells.resize(h[3]);
    read(c.points);
    read(c.src);
    read(c.skin);
    read(c.cells);
    c.run();
    ofstream out(argv[2], ios::binary);
    out.exceptions(ios::failbit | ios::badbit);
    auto write = [&](auto &v) { out.write((char *)v.data(), v.size() * sizeof(v[0])); };
    array<I, 2> heads{I(c.bary.size()), I(c.out.size())};
    write(heads);
    write(c.vt);
    write(c.bary);
    write(c.slot);
    write(c.uv);
    write(c.out);
    write(c.orig);
    write(c.fraction);
}
