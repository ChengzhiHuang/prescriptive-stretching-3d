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
struct Box {
    Point lo, hi;
    void include(Point p) {
        lo={min(lo.x,p.x),min(lo.y,p.y),min(lo.z,p.z)};
        hi={max(hi.x,p.x),max(hi.y,p.y),max(hi.z,p.z)};
    }
    bool touches(const Box& b) const {
        return lo.x<=b.hi.x && hi.x>=b.lo.x && lo.y<=b.hi.y && hi.y>=b.lo.y && lo.z<=b.hi.z && hi.z>=b.lo.z;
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
    bool cut(const Triangle& t, Point normal, Point anchor, Point axis) {
        const double d[] = {normal.dot(t.v[0]-anchor),normal.dot(t.v[1]-anchor),normal.dot(t.v[2]-anchor)};
        if (!(min(d[0],min(d[1],d[2]))<0 && max(d[0],max(d[1],d[2]))>0)) return false;
        lo=INFINITY;
        hi=-INFINITY;
        for (int i=0; i<3; i++) {
            int j=(i+1)%3;
            if ((d[i]<0)==(d[j]<0)) continue;
            double v=axis.dot(t.v[i]-anchor)+axis.dot(t.v[j]-t.v[i])*(d[i]/(d[i]-d[j]));
            lo=min(lo,v);
            hi=max(hi,v);
        }
        return true;
    }
};
// Clip both triangles to the line where their planes meet. The length of
// the common interval is a contour length in metres, NOT penetration depth.
double crossing(const Triangle& a, const Triangle& b) {
    const Point u=a.n(), v=b.n(), axis=u.cross(v);
    Slice ab,ba;
    if (!ab.cut(a,v,b.v[0],axis) || !ba.cut(b,u,a.v[0],axis)) return 0;
    double shift=axis.dot(a.v[0]-b.v[0]);
    double w=min(ab.hi,ba.hi+shift)-max(ab.lo,ba.lo+shift);
    double scale=axis.dot(axis);
    return w>0 && scale>0 ? w/sqrt(scale) : 0;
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
    vector<Point> points;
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
        auto center=[&](int i){ return bounds[i].lo+bounds[i].hi; };
        Box box{center(order[a]),center(order[a])};
        for (int j=a+1;j<b;j++) box.include(center(order[j]));
        Point d=box.hi-box.lo;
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
    void refit() {
        for (auto it=nodes.rbegin();it!=nodes.rend();++it) {
            Node& n=*it;
            if (n.left<0) {
                n.box=bounds[order[n.first]];
                for(int i=1;i<n.count;i++){
                    const auto& b=bounds[order[n.first+i]];
                    n.box.include(b.lo); n.box.include(b.hi);
                }
            } else {
                n.box=nodes[n.left].box;
                n.box.include(nodes[n.right].box.lo);
                n.box.include(nodes[n.right].box.hi);
            }
        }
    }
    void visit(int i,int j,Contact& c) const {
        const Node &a=nodes[i], &b=nodes[j];
        if (!a.box.touches(b.box)) return;
        if (a.left<0 && b.left<0) {
            for(int l=a.first;l<a.first+a.count;l++) for(int m=b.first;m<b.first+b.count;m++) {
                const int s=order[l],t=order[m];
                if (!bounds[s].touches(bounds[t])) continue;
                const double line=crossing(tri(s),tri(t));
                if (line>1e-9) { c.length+=line; ++c.pairs; }
            }
        } else if (a.count>b.count) {
            visit(a.left,j,c); visit(a.right,j,c);
        } else {
            visit(i,b.left,c); visit(i,b.right,c);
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
}
int main(int argc,char** argv) {
    selfTest();
    if (argc==2 && string(argv[1])=="--self-test") return 0;
    const bool bonePairs=argc==3 && string(argv[2])=="--bones";
    if (argc!=2 && !bonePairs) return 2;
    ifstream in(argv[1],ios::binary);
    in.exceptions(ios::failbit|ios::badbit);
    auto read=[&](auto& v){ in.read(reinterpret_cast<char*>(v.data()),v.size()*sizeof(v[0])); };
    array<uint32_t,5> h;
    read(h);
    auto [nv,nf,nm,np,nframes]=h;
    Geometry g;
    g.points.resize(nv); g.faces.resize(nf); g.bounds.resize(nf); g.order.resize(nf);
    iota(g.order.begin(),g.order.end(),0);
    vector<uint32_t> offsets(np+1);
    read(offsets);
    read(g.faces);
    for (const auto& f:g.faces) if(max({f.a,f.b,f.c})>=nv) throw runtime_error("Bad face");
    if(offsets.back()!=nf || nm>=np || !nm) throw runtime_error("Bad parts");
    vector<float> frame(3*nv);
    for (unsigned s=0;s<nframes;s++) {
        read(frame);
        for(unsigned i=0;i<nv;i++) {
            Point p{frame[3*i],frame[3*i+1],frame[3*i+2]};
            if(!isfinite(p.dot(p))) throw runtime_error("Invalid posed vertex");
            g.points[i]=p;
        }
        g.updateFaces();
        if (!s) for(unsigned i=0;i<np;i++) g.roots.push_back(g.build(offsets[i],offsets[i+1]));
        g.refit();
        // Muscle-muscle (unordered) and muscle-bone, including cartilages.
        for(unsigned i=0;i<(bonePairs?np:nm);i++) for(unsigned j=i+1;j<np;j++) {
            Contact c;
            g.visit(g.roots[i],g.roots[j],c);
            if(c.pairs) cout<<i<<' '<<j<<' '<<c.pairs<<' '<<c.length*1000<<'\n';
        }
        cout<<"-\n";
    }
}
