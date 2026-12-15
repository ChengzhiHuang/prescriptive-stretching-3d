// Use the unmodified survey predicate for both self and cross-material pairs.
// The original command-line entry point is not called from this shared library.
#ifdef __clang__
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wreturn-type"
#endif
#define main offline_survey_main
#include "../intersections.cpp"
#undef main
#ifdef __clang__
#pragma clang diagnostic pop
#endif
#include <cstring>
using Id = int32_t;
struct Aabb {
    int lo[3], hi[3];
    bool overlap(const Aabb &b) const {
        return (lo[0] <= b.hi[0]) & (hi[0] >= b.lo[0]) & (lo[1] <= b.hi[1]) & (hi[1] >= b.lo[1]) &
               (lo[2] <= b.hi[2]) & (hi[2] >= b.lo[2]);
    }
    void add(const Aabb &b) {
        for (int i = 0; i < 3; i++) {
            lo[i] = min(lo[i], b.lo[i]);
            hi[i] = max(hi[i], b.hi[i]);
        }
    }
    int center(int k) const { return lo[k] + hi[k]; }
};
using P = array<int, 3>;
struct Branch {
    int a, b, n, start, dirty;
};
struct Scratch {
    vector<P> x;
    vector<Point> skin;
    vector<Aabb> bb, nb;
};
struct Search {
    int nv, nf, dirty, skinVertex, skinFace, skinRoot = -1;
    vector<Face> f;
    vector<array<int, 4>> nodes;
    vector<array<double, 4>> weights;
    vector<Branch> nodesBVH;
    vector<int> order;
    bool changed(int face) const { return face >= dirty && face < skinFace; }
    int build(int a, int b, vector<Aabb> &bounds) {
        int i = nodesBVH.size();
        nodesBVH.push_back({-1, -1, b - a, a, 0});
        if (b - a <= 3) {
            for (int j = a; j < b; ++j)
                nodesBVH[i].dirty |= changed(order[j]);
            return i;
        }
        Aabb q = bounds[order[a]];
        for (int j = a + 1; j < b; ++j)
            q.add(bounds[order[j]]);
        int k = 0;
        for (int l = 1; l < 3; ++l)
            if (q.hi[l] - q.lo[l] > q.hi[k] - q.lo[k])
                k = l;
        int m = (a + b) / 2;
        nth_element(order.begin() + a, order.begin() + m, order.begin() + b,
                    [&](int u, int v) { return bounds[u].center(k) < bounds[v].center(k); });
        int u = build(a, m, bounds), v = build(m, b, bounds);
        nodesBVH[i].a = u;
        nodesBVH[i].b = v;
        nodesBVH[i].dirty = nodesBVH[u].dirty | nodesBVH[v].dirty;
        return i;
    }
    inline void bounds(const vector<P> &x, vector<Aabb> &b) const {
        for (int i = 0; i < nf; i++) {
            const Face &z = f[i];
            auto a = x[z.a], c = x[z.b], d = x[z.c];
            for (int j = 0; j < 3; j++) {
                b[i].lo[j] = min(a[j], min(c[j], d[j]));
                b[i].hi[j] = max(a[j], max(c[j], d[j]));
            }
        }
    }
    void fit(Scratch &s, const Point *y, double scale, const Point *extra) const {
        s.x.resize(nv);
        s.bb.resize(nf);
        s.nb.resize(nodesBVH.size());
        for (int i = 0; i < skinVertex; i++) {
            double x = 0, v = 0, z = 0;
            for (int k = 0; k < 4; ++k) {
                auto a = y[nodes[i][k]];
                double w = weights[i][k];
                x += w * a.x;
                v += w * a.y;
                z += w * a.z;
            }
            if (extra) {
                double a = 0, b = 0;
                for (int k = 0; k < 4; k++) {
                    if (nodes[i][k] == 7418)
                        a = weights[i][k];
                    if (nodes[i][k] == 24064)
                        b = weights[i][k];
                }
                double q = min(a, b);
                x += q * extra->x;
                v += q * extra->y;
                z += q * extra->z;
            }
            s.x[i] = {int(float(floor(x * scale + .5))), int(float(floor(v * scale + .5))),
                      int(float(floor(z * scale + .5)))};
        }
        // Tissue vertices follow the packed decoder. The separate skin
        // surface uses the unmodified posed boundary at renderer precision.
        // Keep fractions of a tissue grid unit in the narrow phase.
        s.skin.resize(nv - skinVertex);
        for (int i = skinVertex; i < nv; ++i) {
            const Point &p = y[i - skinVertex];
            Point a{double(float(p.x)) * scale, double(float(p.y)) * scale, double(float(p.z)) * scale};
            s.skin[i - skinVertex] = a;
            s.x[i] = {int(a.x), int(a.y), int(a.z)};
        }
        bounds(s.x, s.bb);
        // The coarse box must enclose fractional coordinates after truncation.
        for (int i = skinFace; i < nf; ++i)
            for (int k = 0; k < 3; ++k) {
                --s.bb[i].lo[k];
                ++s.bb[i].hi[k];
            }
        for (int i = int(nodesBVH.size()) - 1; i >= 0; --i) {
            const auto &t = nodesBVH[i];
            Aabb result;
            if (t.a < 0) {
                result = s.bb[order[t.start]];
                for (int j = 1; j < t.n; j++)
                    result.add(s.bb[order[t.start + j]]);
            } else {
                result = s.nb[t.a];
                result.add(s.nb[t.b]);
            }
            s.nb[i] = result;
        }
    }
};
struct Query {
    const Search &g;
    const Scratch &s;
    int *hits, n = 0, capacity = 0;
    double eps;
    inline Triangle tri(Face f) const {
        auto p = [&](int i) {
            if (i >= g.skinVertex) return s.skin[i - g.skinVertex];
            const auto &r = s.x[i];
            return Point{double(r[0]), double(r[1]), double(r[2])};
        };
        return {{p(f.a), p(f.b), p(f.c)}};
    }
    void collect(int i, int j) {
        auto &a = g.nodesBVH[i];
        auto &b = g.nodesBVH[j];
        if (!(a.dirty | b.dirty) || !s.nb[i].overlap(s.nb[j]))
            return;
        if (i == j && a.a >= 0) {
            collect(a.a, a.a);
            collect(a.a, a.b);
            collect(a.b, a.b);
            return;
        }
        if (a.a < 0 && b.a < 0) {
            for (int l = a.start; l < a.start + a.n; l++)
                for (int m = (i == j ? l + 1 : b.start); m < b.start + b.n; m++) {
                    const int u = g.order[l], v = g.order[m];
                    if (!(g.changed(u) || g.changed(v)) || !s.bb[u].overlap(s.bb[v]))
                        continue;
                    auto face = g.f[u], other = g.f[v];
                    auto shares = [&](unsigned id) {
                        return (id == other.a) | (id == other.b) | (id == other.c);
                    };
                    // Faces sharing an edge are either coplanar or meet only
                    // on that edge. Test all other pairs, even at a shared vertex.
                    if (shares(face.a) + shares(face.b) + shares(face.c) > 1)
                        continue;
                    if (crossing(tri(face), tri(other)) > eps) {
                        if (n < capacity) {
                            hits[n * 2] = u;
                            hits[n * 2 + 1] = v;
                        }
                        n++;
                    }
                }
        } else if (a.n > b.n) {
            collect(a.a, j);
            collect(a.b, j);
        } else {
            collect(i, b.a);
            collect(i, b.b);
        }
    }
};
extern "C" Search *buildSearch(int nv, int nf, int changed, int skinVertex, int skinFace, const Point *v, const Face *f,
                               const array<int, 4> *k, const array<double, 4> *w) {
    auto g = new Search();
    g->nv = nv;
    g->nf = nf;
    g->dirty = changed;
    g->skinVertex = skinVertex;
    g->skinFace = skinFace;
    g->f.assign(f, f + nf);
    g->nodes.assign(k, k + skinVertex);
    g->weights.assign(w, w + skinVertex);
    g->order.resize(nf);
    iota(g->order.begin(), g->order.end(), 0);
    vector<P> x(nv);
    vector<Aabb> bb(nf);
    for (int i = 0; i < nv; i++)
        x[i] = {int(v[i].x * 100000), int(v[i].y * 100000), int(v[i].z * 100000)};
    g->bounds(x, bb);
    g->build(0, skinFace, bb);
    if (skinFace < nf) g->skinRoot = g->build(skinFace, nf, bb);
    return g;
}
extern "C" int execute(const Search *g, const Point *y, double scale, int cap, int *hits, int count) {
    static thread_local Scratch scratch;
    Point delta{};
    if (count == 26292)
        delta = y[26291] + y[26291] - y[7418] - y[24064];
    g->fit(scratch, y, scale, count == 26292 ? &delta : nullptr);
    Query q{*g, scratch, hits, 0, cap, 1e-9 * scale};
    q.collect(0, 0);
    if (g->skinRoot >= 0) q.collect(0, g->skinRoot);
    return q.n;
}
extern "C" void release(Search *g) { delete g; }
