// Offline, one BVH per labelled anatomical structure. Topology is constant.
// Refit every frame. No anatomical pair exclusions (even at tendon insertions).
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <numeric>
#include <stdexcept>
#include <string>
#include <vector>
using namespace std;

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
        return min(d[0],min(d[1],d[2]))<0 && max(d[0],max(d[1],d[2]))>0;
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
// Clip both triangles to the line where their planes meet. The length of
// the common interval is a contour length in metres, NOT penetration depth.
double crossing(const Triangle& a, const Triangle& b) {
    Slice ab,ba;
    const Point v=b.n();
    if (!ab.straddles(a,v,b.v[0])) return 0;
    const Point u=a.n();
    if (!ba.straddles(b,u,a.v[0])) return 0;
    const Point axis=u.cross(v);
    ab.cut(a,b.v[0],axis);
    ba.cut(b,a.v[0],axis);
    double shift=axis.dot(a.v[0]-b.v[0]);
    double w=min(ab.hi,ba.hi+shift)-max(ab.lo,ba.lo+shift);
    double scale=axis.dot(axis);
    return w>0 && scale>0 ? w/sqrt(scale) : 0;
}
// Re-anchor the two intervals at a shared vertex. With unrelated
// origins, two intervals meeting only at their endpoint may acquire a
// tiny spurious overlap from the shift/cancellation in crossing().
double alignedCrossing(Triangle a, Triangle b) {
    for (int i=0;i<3;++i) for (int j=0;j<3;++j) {
        Point d=a.v[i]-b.v[j];
        if (d.x!=0 || d.y!=0 || d.z!=0) continue;
        swap(a.v[i],a.v[0]);
        swap(b.v[j],b.v[0]);
        return crossing(a,b);
    }
    return crossing(a,b);
}
struct Node {
    Box box;
    int left=-1,right=-1,first=0,count=0;
};
struct Contact {
    int pairs=0;
    double length=0;
};
struct Geometry {
    bool standaloneSkeleton=false;
    vector<Vertex> points;
    vector<Face> faces;
    vector<int> order,roots;
    vector<Box> bounds;
    vector<Node> nodes;
    Triangle tri(int i) const {
        const Face& t=faces[i];
        return {{points[t.a],points[t.b],points[t.c]}};
    }
    int build(int a, int b) {
        if (a>=b) throw runtime_error("Empty structure");
        int id=int(nodes.size());
        nodes.emplace_back();
        nodes[id].count=b-a;
        nodes[id].first=a;
        if (b-a<=4) return id;
        auto center=[&](int i){ return Point(bounds[i].lo)+Point(bounds[i].hi); };
        Point lo=center(order[a]),hi=lo;
        for (int j=a+1;j<b;j++) {
            Point p=center(order[j]);
            lo={min(lo.x,p.x),min(lo.y,p.y),min(lo.z,p.z)};
            hi={max(hi.x,p.x),max(hi.y,p.y),max(hi.z,p.z)};
        }
        Point d=hi-lo;
        int k=d.x>d.y ? 0:1;
        if (d.z>d[k]) k=2;
        int m=(a+b)/2;
        nth_element(order.begin()+a,order.begin()+m,order.begin()+b,[&](int i,int j){return center(i)[k]<center(j)[k];});
        int l=build(a,m), r=build(m,b);
        nodes[id].left=l;
        nodes[id].right=r;
        return id;
    }
    void updateFaces() {
        for (size_t i=0;i<faces.size();i++) {
            const Face& f=faces[i];
            Box b{points[f.a],points[f.a]};
            b.include(points[f.b]);
            b.include(points[f.c]);
            bounds[i]=b;
        }
    }
    // Pack leaves in traversal order once per exercise. The sorted ranges
    // never cross anatomical labels. Subsequent refits read contiguous bounds.
    void pack() {
        vector<Face> sorted(faces.size());
        for (size_t i=0;i<order.size();i++) sorted[i]=faces[order[i]];
        faces.swap(sorted);
        vector<int>().swap(order);
        updateFaces();
    }
    void refit() {
        for (auto it=nodes.rbegin();it!=nodes.rend();++it) {
            Node& n=*it;
            if (n.left<0) {
                n.box=bounds[n.first];
                for(int i=1;i<n.count;i++){
                    const auto& b=bounds[n.first+i];
                    n.box.include(b.lo); n.box.include(b.hi);
                }
            } else {
                n.box=nodes[n.left].box;
                n.box.include(nodes[n.right].box.lo);
                n.box.include(nodes[n.right].box.hi);
            }
        }
    }
    template<bool samePart=false>
    void visit(int i,int j,Contact& c) const {
        const Node &a=nodes[i], &b=nodes[j];
        if (!a.box.touches(b.box)) return;
        if constexpr (samePart) {
            if (i==j && a.left>=0) {
                visit<true>(a.left,a.left,c);
                visit<true>(a.left,a.right,c);
                visit<true>(a.right,a.right,c);
                return;
            }
        }
        if (a.left<0 && b.left<0) {
            for(int s=a.first;s<a.first+a.count;s++)
              for(int t=(samePart && i==j ? s+1 : b.first);t<b.first+b.count;t++) {
                if (!bounds[s].touches(bounds[t])) continue;
                if constexpr (samePart) {
                    // Edge neighbours meet along that edge or are coplanar.
                    // Sharing just a vertex still permits a proper crossing.
                    const auto& f=faces[s];
                    const auto& g=faces[t];
                    auto shared=[&](uint32_t v) { return (v==g.a) | (v==g.b) | (v==g.c); };
                    if (shared(f.a)+shared(f.b)+shared(f.c)>1) continue;
                }
                const double line=standaloneSkeleton
                    ? alignedCrossing(tri(s),tri(t)) : crossing(tri(s),tri(t));
                if (line>(standaloneSkeleton ? 0.0 : 1e-9)) { c.length+=line; ++c.pairs; }
            }
        } else if (a.count>b.count) {
            visit<samePart>(a.left,j,c); visit<samePart>(a.right,j,c);
        } else {
            visit<samePart>(i,b.left,c); visit<samePart>(i,b.right,c);
        }
    }
};
void selfTest() {
    Triangle a{{{0,0,0},{1,0,0},{0,1,0}}}, b{{{.25,0,-1},{.25,0,1},{.25,1,0}}};
    if (abs(crossing(a,b)-.75)>1e-10 || abs(crossing(b,a)-.75)>1e-10 || crossing(a,a)!=0)
        throw runtime_error("Transverse segment or coplanar test failed");
    for(auto& p:b.v) p.x+=2;
    if(crossing(a,b)!=0) throw runtime_error("Disjoint triangles reported");
    b={{{0,0,0},{1,0,0},{0,1,1}}};
    if(crossing(a,b)!=0) throw runtime_error("Tangency reported");

    // Sharing the point (0,0,0) is legitimate tangency. Rotating the
    // other two vertices across the first triangle opens an intersection
    // that starts at exactly this point. Keep even tiny proper crossings.
    Triangle limb{{{1,0,0},{0,1,0},{0,0,0}}};
    Triangle touch{{{-1,-1,-1},{0,0,0},{-1,-1,1}}};
    Triangle through{{{1,1,-1},{0,0,0},{1,1,1}}};
    if (alignedCrossing(limb,touch)!=0 || alignedCrossing(limb,through)<=0)
        throw runtime_error("Shared vertex classification failed");
    const double tiny=1./(1ULL<<34);
    for (auto& p:through.v) p={p.x*tiny,p.y*tiny,p.z*tiny};
    const double overlap=alignedCrossing(limb,through);
    if (!(overlap>0 && overlap<1e-9))
        throw runtime_error("Sub-nanometre proper crossing lost");

    // Force a split and repack, then move a formerly disjoint part into
    // contact. The second frame must refit the BVH rather than reuse it.
    Geometry g;
    g.points={{0,0,0},{1,0,0},{0,1,0},{2.25f,0,-1},{2.25f,0,1},{2.25f,1,0},
              {3,0,0},{4,0,0},{3,1,0}};
    g.faces={{6,7,8},{6,7,8},{0,1,2},{6,7,8},{6,7,8},{3,4,5}};
    g.order={0,1,2,3,4,5};
    g.bounds.resize(g.faces.size());
    g.updateFaces();
    int i=g.build(0,5),j=g.build(5,6);
    g.pack();
    g.refit();
    Contact c;
    g.visit(i,j,c);
    if(c.pairs) throw runtime_error("Disjoint structures reported");
    for(int k=3;k<6;k++) g.points[k].x-=2;
    g.updateFaces();
    g.refit();
    g.visit(i,j,c);
    if(c.pairs!=1 || abs(c.length-.75)>1e-10) throw runtime_error("BVH lost a crossing");

    // Count a single pair exactly once, both inside a leaf and across
    // children. The two triangles on the left share only the origin.
    for(int n:{2,6}) {
        Geometry folded;
        folded.points={{1,0,0},{0,1,0},{0,0,0},{1,1,-1},{0,0,1},
                       {3,0,0},{4,0,0},{3,1,0},{-3,0,0},{-4,0,0},{-3,1,0}};
        folded.faces={{0,1,2},{3,2,4}};
        folded.faces.resize(n,{5,6,7});
        if(n==6) folded.faces[4]=folded.faces[5]={8,9,10};
        folded.order.resize(n);
        iota(folded.order.begin(),folded.order.end(),0);
        folded.bounds.resize(n);
        folded.updateFaces();
        int root=folded.build(0,n);
        folded.pack();
        folded.refit();
        Contact self;
        folded.visit<true>(root,root,self);
        if (self.pairs!=1) throw runtime_error("Internal fold missed or counted twice");
        folded.points[3]={-1,-1,-1};
        folded.updateFaces();
        folded.refit();
        self={};
        folded.visit<true>(root,root,self);
        if (self.pairs) throw runtime_error("Shared point mistaken for internal fold");
    }
}
int main(int argc,char** argv) {
    selfTest();
    if (argc==2 && string(argv[1])=="--self-test") return 0;
    const bool atlas=argc==3 && string(argv[2])=="--atlas";
    const bool bonePairs=atlas || (argc==3 && string(argv[2])=="--bones");
    if (argc!=2 && !bonePairs) return 2;
    // The atlas survey streams each complete posed mesh directly. Keep
    // the counted file format for standalone skeletons and diagnostics.
    const bool stream=string(argv[1])=="-";
    ifstream file;
    if (!stream) file.open(argv[1],ios::binary);
    istream& in=stream ? cin : file;
    in.exceptions(ios::failbit|ios::badbit);
    auto read=[&](auto& v){ in.read(reinterpret_cast<char*>(v.data()),v.size()*sizeof(v[0])); };
    array<uint32_t,5> h;
    read(h);
    auto [nv,nf,nm,np,nframes]=h;
    if (atlas && (!nm || nm+1>=np)) throw runtime_error("Missing muscle, bone or skin layer");
    Geometry g;
    g.standaloneSkeleton=bonePairs && nm==0;
    g.points.resize(nv); g.faces.resize(nf); g.bounds.resize(nf); g.order.resize(nf);
    iota(g.order.begin(),g.order.end(),0);
    vector<uint32_t> offsets(np+1);
    read(offsets);
    read(g.faces);
    for (const auto& f:g.faces) if(max({f.a,f.b,f.c})>=nv) throw runtime_error("Bad face");
    if(offsets.front()!=0 || offsets.back()!=nf || nm>=np || (!nm && !bonePairs) || (stream ? nframes!=0 : !nframes))
        throw runtime_error("Bad parts or missing frames");
    for (unsigned i=0;i<np;i++) if(offsets[i]>=offsets[i+1]) throw runtime_error("Empty structure");
    g.nodes.reserve(nf);
    for (unsigned s=0;stream || s<nframes;s++) {
        // EOF only at a frame boundary. read() still rejects partial data.
        if (stream && in.peek()==istream::traits_type::eof()) {
            if (!s) throw runtime_error("Missing streamed frames");
            break;
        }
        read(g.points);
        for (const auto& p:g.points)
            if(!isfinite(p.x) || !isfinite(p.y) || !isfinite(p.z)) throw runtime_error("Invalid posed vertex");
        g.updateFaces();
        if (!s) {
            for(unsigned i=0;i<np;i++) g.roots.push_back(g.build(offsets[i],offsets[i+1]));
            g.pack();
        }
        g.refit();
        // In an atlas the last label is the closed skin. Its internal
        // collisions are tested independently by IPC.
        if(atlas) for(unsigned i=0;i+1<np;i++) {
            Contact c;
            g.visit<true>(g.roots[i],g.roots[i],c);
            if(c.pairs) cout<<i<<' '<<i<<' '<<c.pairs<<' '<<c.length*1000<<'\n';
        }
        // Unordered pairs of distinct structures, including cartilages.
        for(unsigned i=0;i<(bonePairs?np:nm);i++) for(unsigned j=i+1;j<np;j++) {
            Contact c;
            g.visit(g.roots[i],g.roots[j],c);
            if(c.pairs) cout<<i<<' '<<j<<' '<<c.pairs<<' '<<c.length*1000<<'\n';
        }
        cout<<"-\n";
    }
}
