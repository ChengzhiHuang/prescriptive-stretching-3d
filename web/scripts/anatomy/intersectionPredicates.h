// Shared by the reference BVH, the offline fitter and Metal's CPU narrow phase.
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>

namespace stretch {
using std::min;
using std::max;
using std::swap;
using std::sqrt;

struct Point {
    double x, y, z;
    double operator[](int i) const { return i==0 ? x : i==1 ? y : z; }
    Point operator-(Point b) const { return {x-b.x, y-b.y, z-b.z}; }
    Point operator+(Point b) const { return {x+b.x, y+b.y, z+b.z}; }
    double dot(Point b) const { return x*b.x+y*b.y+z*b.z; }
    Point cross(Point b) const { return {y*b.z-z*b.y, z*b.x-x*b.z, x*b.y-y*b.x}; }
};
// Input coordinates are float32. A box selects original endpoint values,
// so it needs no additional rounding. Plane and segment tests stay double.
struct Vertex {
    float x,y,z;
    operator Point() const { return {x,y,z}; }
};
static_assert(sizeof(Vertex)==3*sizeof(float));
struct Box {
    alignas(16) Vertex lo, hi;
    void include(Vertex p) {
        lo={min(lo.x,p.x),min(lo.y,p.y),min(lo.z,p.z)};
        hi={max(hi.x,p.x),max(hi.y,p.y),max(hi.z,p.z)};
    }
    bool touches(const Box& b) const {
        // Evaluate all axes together to permit vector comparisons.
        return (lo.x<=b.hi.x) & (hi.x>=b.lo.x) & (lo.y<=b.hi.y) & (hi.y>=b.lo.y) &
               (lo.z<=b.hi.z) & (hi.z>=b.lo.z);
    }
};
struct Face { uint32_t a,b,c; };
struct Triangle {
    Point v[3];
    Point n() const { return (v[1]-v[0]).cross(v[2]-v[0]); }
};
struct Slice {
    double lo, hi;
    // Strict straddling: tangency and shared coplanar patches have no
    // transverse intersection. A single vertex on the plane is allowed.
    double d[3];
    bool straddles(const Triangle& t, Point normal, Point anchor) {
        for (int i=0;i<3;i++) d[i]=normal.dot(t.v[i]-anchor);
        return ((d[0]<0) | (d[1]<0) | (d[2]<0)) & ((d[0]>0) | (d[1]>0) | (d[2]>0));
    }
    void cut(const Triangle& t, Point anchor, Point axis) {
        lo=INFINITY;
        hi=-INFINITY;
        for (int i=0; i<3; i++) {
            int j=(i+1)%3;
            if ((d[i]<0)==(d[j]<0)) continue;
            double v=axis.dot(t.v[i]-anchor)+axis.dot(t.v[j]-t.v[i])*(d[i]/(d[i]-d[j]));
            lo=min(lo,v);
            hi=max(hi,v);
        }
    }
};
// Only candidates straddling both planes need interval construction.
[[gnu::noinline]] static double intervals(const Triangle& a, const Triangle& b,
                                         Slice& ab, Slice& ba, Point u, Point v) {
    const Point axis=u.cross(v);
    ab.cut(a,b.v[0],axis);
    ba.cut(b,a.v[0],axis);
    double shift=axis.dot(a.v[0]-b.v[0]);
    double w=min(ab.hi,ba.hi+shift)-max(ab.lo,ba.lo+shift);
    double scale=axis.dot(axis);
    return w>0 && scale>0 ? w/sqrt(scale) : 0;
}
// Clip both triangles to the line where their planes meet. The length of
// the common interval is a contour length in metres, NOT penetration depth.
[[gnu::always_inline]] inline double crossing(const Triangle& a, const Triangle& b) {
    Slice ab,ba;
    const Point v=b.n();
    if (!ab.straddles(a,v,b.v[0])) return 0;
    const Point u=a.n();
    if (!ba.straddles(b,u,a.v[0])) return 0;
    return intervals(a,b,ab,ba,u,v);
}
// Re-anchor the two intervals at a shared vertex. With unrelated
// origins, two intervals meeting only at their endpoint may acquire a
// tiny spurious overlap from the shift/cancellation in crossing().
inline double alignedCrossing(Triangle a, Triangle b) {
    for (int i=0;i<3;++i) for (int j=0;j<3;++j) {
        Point d=a.v[i]-b.v[j];
        if (d.x!=0 || d.y!=0 || d.z!=0) continue;
        swap(a.v[i],a.v[0]);
        swap(b.v[j],b.v[0]);
        return crossing(a,b);
    }
    return crossing(a,b);
}
} // namespace stretch
