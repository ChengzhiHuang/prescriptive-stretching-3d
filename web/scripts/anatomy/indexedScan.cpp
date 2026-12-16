// Portable CPU accelerator for strict atlas sweeps. Use the regular BVH for
// an independent reference and for standalone bone or historical mesh scans.
#include "metal/layout.h"
#include <iostream>

namespace {
using namespace stretch;
using std::cin;
using std::cout;

// Pack four sibling bounds per node. These are input float coordinates,
// copied without arithmetic, and touching bounds always pass.
using Four = float __attribute__((vector_size(16)));
using Bits = int __attribute__((vector_size(16)));
struct Children {
    Four ax,bx,ay,by,az,bz;
    inline unsigned touch(const Box& b) const {
        auto all=[](float f){ return Four{f,f,f,f}; };
        const Bits m=(ax<=all(b.hi.x)) & (bx>=all(b.lo.x)) & (ay<=all(b.hi.y)) &
                     (by>=all(b.lo.y)) & (az<=all(b.hi.z)) & (bz>=all(b.lo.z));
#ifdef __SSE__
        return __builtin_ia32_movmskps((Four)m);
#else
        Bits t=m & Bits{1,2,4,8};
        return t[0]+t[1]+t[2]+t[3];
#endif
    }
    void put(const Box& b, Index k) {
        ax[k]=b.lo.x; ay[k]=b.lo.y; az[k]=b.lo.z;
        bx[k]=b.hi.x; by[k]=b.hi.y; bz[k]=b.hi.z;
    }
};

inline double span(const Box& b) {
    Point d=Point(b.hi)-Point(b.lo);
    return max(d.x,max(d.y,d.z));
}

// The broad phase is independent of winding. Use a deliberately wide
// uncertainty band for each signed volume. For overlapping boxes every
// coordinate difference is bounded by the sum of the two spans. Each
// determinant uses six products of three differences in double precision.
inline bool separated(Point normal, Point origin, const Triangle& t, double err) {
    const double a=normal.dot(t.v[0]-origin);
    const double b=normal.dot(t.v[1]-origin);
    const double c=normal.dot(t.v[2]-origin);
    return min(a,min(b,c))>err || max(a,max(b,c))< -err;
}

// At the common point the four radial edges u,v,x,y must satisfy
// a*u + b*v - c*x - d*y = 0 for some nonzero nonnegative coefficients.
// Mixed definite cofactor signs exclude this. Keep rank-deficient cases.
inline bool apart(Point u, Point v, Point x, Point y, double err) {
    Point a=u.cross(v), b=x.cross(y);
    const double p=a.dot(x), q=-a.dot(y), r=-b.dot(u), s=b.dot(v);
    return min(min(p,q),min(r,s))< -err && max(max(p,q),max(r,s))>err;
}

struct Search {
    Layout& layout;
    vector<Key> f;
    vector<Vertex> points;
    vector<Box> bounds;
    vector<Children> groups;
    vector<Index> output;
    Index n,first;

    explicit Search(Layout& l):layout(l),f(l.queries.size()),points(l.aliases.size()) {
        n=f.size();
        Index capacity=4;
        while(capacity<n) capacity*=4;
        first=(capacity-1)/3;
        bounds.resize(first+n+4);
        groups.resize(first);
    }
    void refit() {
        const Box empty{{INFINITY,INFINITY,INFINITY},{-INFINITY,-INFINITY,-INFINITY}};
        for (Index i=0;i<n;i++) {
            const Key& k=f[i];
            Box bb{points[k[0]],points[k[0]]};
            bb.include(points[k[1]]);
            bb.include(points[k[2]]);
            bounds[first+i]=bb;
        }
        for (Index i=0;i<4;i++) bounds[first+i+n]=empty;
        for (Index j=first;j>0;) {
            const Index i=--j;
            Box bb=empty;
            if (4*i+1<first+n) for (Index k=0;k<4;k++) {
                const Box& c=bounds[4*i+1+k];
                bb.lo={min(c.lo.x,bb.lo.x),min(c.lo.y,bb.lo.y),min(c.lo.z,bb.lo.z)};
                bb.hi={max(c.hi.x,bb.hi.x),max(c.hi.y,bb.hi.y),max(c.hi.z,bb.hi.z)};
                groups[i].put(c,k);
            }
            bounds[i]=bb;
        }
    }
    void leaf(Index i, Index j) {
        for (Index x=4*i+1;x<=4*i+4 && x<first+n;x++) {
            unsigned bits=groups[j].touch(bounds[x]);
            if (i==j) bits&=(1u<<(x-4*i-1))-1;
            if (!bits) continue;
            const auto& a=f[x-first];
            const Triangle A{{points[a[0]],points[a[1]],points[a[2]]}};
            const Point an=A.n();
            const double len=span(bounds[x]);
            while(bits) {
                const Index y=4*j+1+__builtin_ctz(bits);
                bits&=bits-1;
                const auto& b=f[y-first];
                if (a[3] & b[3]) continue; // separate skin IPC pass
                auto share=[&](Index v){return (b[0]==v)|(b[1]==v)|(b[2]==v);};
                const bool u=share(a[0]),v=share(a[1]),w=share(a[2]);
                const int matches=u+v+w;
                if (matches>=2) continue; // same edge, no transverse segment
                const Triangle B{{points[b[0]],points[b[1]],points[b[2]]}};
                const double d=len+span(bounds[y]), err=d*d*d*1e-12;
                if (matches) {
                    int k=u ? 0 : v ? 1 : 2;
                    auto o=A.v[k];
                    if (apart(A.v[u?1:0]-o,A.v[w?1:2]-o,B.v[a[k]==b[0]?1:0]-o,
                              B.v[a[k]==b[2]?1:2]-o,err)) continue;
                } else if (separated(an,A.v[0],B,err) || separated(B.n(),B.v[0],A,err)) continue;
                output.push_back(x-first);
                output.push_back(y-first);
            }
        }
    }

    // Only descend through the lower triangle on the diagonal. For two
    // distinct nodes, visit every overlapping Cartesian pair of children.
    void visit(Index i, Index j) {
        if (4*i+1>=first) return leaf(i,j);
        for (Index x=4*i+1;x<=4*i+4;x++) {
            unsigned bits=groups[j].touch(bounds[x]);
            if (i==j) bits&=(1u<<(x-4*i))-1;
            while (bits) {
                Index y=4*j+1+__builtin_ctz(bits);
                bits&=bits-1;
                visit(x,y);
            }
        }
    }
    std::string frame(bool initial) {
        for (Index i=0;i<points.size();i++) {
            const auto& p=points[i];
            require(std::isfinite(p.x) && std::isfinite(p.y) && std::isfinite(p.z),"Invalid position");
            require(!std::memcmp(&p,&points[layout.aliases[i]],sizeof(Vertex)),"Inconsistent vertex binding");
        }
        if (initial) layout.arrange(points.data(),f.data());
        output.clear();
        refit();
        visit(0,0);
        require(output.size()<=UINT32_MAX,"Candidate overflow");
        // Recover all original face windings and labels. No detector or
        // measurement tolerance is changed by the grouping.
        return layout.measure(points.data(),output.size()/2,output.data());
    }
};

template<class T> void read(vector<T>& v) {
    if (!cin.read(reinterpret_cast<char*>(v.data()),v.size()*sizeof(T)))
        throw std::runtime_error("Truncated topology or pose");
}
}

int main() try {
    std::ios::sync_with_stdio(false);
    cin.tie(nullptr);
    // Additional sixth word = number of real bindings, excluding skin.
    vector<Index> h(6);
    read(h);
    const Index nv=h[0],nf=h[1],np=h[3],bound=h[5];
    require(h[2]>0 && np>2 && h[2]<np-1 && h[4]==0 && bound>0 && bound<nv &&
            np<=nf && nf < (1u<<27) && nv < (1u<<27),"Invalid atlas header");
    vector<Index> offsets(np+1),faces(nf*3),bindings(bound*6);
    read(offsets); read(faces); read(bindings);
    Layout layout(nv,nf,np,false,offsets.data(),faces.data(),bindings.data(),bound);
    Search scan(layout);
    bool first=true;
    while (cin.peek()!=std::istream::traits_type::eof()) {
        read(scan.points);
        cout<<scan.frame(first)<<std::flush;
        first=false;
    }
    require(cin.eof() && !first,"Missing pose stream");
    return 0;
} catch (const std::exception& error) {
    std::cerr<<"Indexed atlas scan failed: "<<error.what()<<'\n';
    return 1;
}
