// Offline, one BVH per labelled anatomical structure. Topology is constant.
// Refit every changed part. No anatomical pair exclusions (even at tendon insertions).
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <iostream>
#include <numeric>
#include <stdexcept>
#include <string>
#include <vector>
using namespace std;

#include "intersectionPredicates.h"
using namespace stretch;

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
    void updateFaces() { updateFaces(0,faces.size()); }
    void updateFaces(size_t first,size_t end) {
        for (size_t i=first;i<end;i++) {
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
    void refit() { refit(0,nodes.size()); }
    void refit(size_t first,size_t end) {
        while (end>first) {
            Node& n=nodes[--end];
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
int main(int argc,char** argv) try {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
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
    // Use the full index range, not an assumed vertex layout. Non-contiguous
    // or shared vertices can only cause extra work, never a missed update.
    struct Span { uint32_t first, end; };
    vector<Span> spans(np,{nv,0});
    for (unsigned i=0;i<np;i++) for (unsigned j=offsets[i];j<offsets[i+1];j++) {
        const auto f=g.faces[j];
        spans[i].first=min({spans[i].first,f.a,f.b,f.c});
        spans[i].end=max({spans[i].end,f.a+1,f.b+1,f.c+1});
    }
    vector<Vertex> previous(nv);
    vector<uint8_t> dirty(np,1), recheck(np);
    g.nodes.reserve(nf);
    for (unsigned s=0;stream || s<nframes;s++) {
        // EOF only at a frame boundary. read() still rejects partial data.
        if (stream && in.peek()==istream::traits_type::eof()) {
            if (!s) throw runtime_error("Missing streamed frames");
            break;
        }
        g.points.swap(previous);
        read(g.points);
        for (const auto& p:g.points)
            if(!isfinite(p.x) || !isfinite(p.y) || !isfinite(p.z)) throw runtime_error("Invalid posed vertex");
        if (!s) {
            g.updateFaces();
            for(unsigned i=0;i<np;i++) g.roots.push_back(g.build(offsets[i],offsets[i+1]));
            g.pack();
            g.refit();
        } else for (unsigned i=0;i<np;i++) {
            const auto [first,end]=spans[i];
            const bool moved=memcmp(g.points.data()+first,previous.data()+first,
                                    (end-first)*sizeof(Vertex))!=0;
            dirty[i]=moved || recheck[i];
            if (!moved) continue;
            g.updateFaces(offsets[i],offsets[i+1]);
            g.refit(g.roots[i],i+1<np ? g.roots[i+1] : g.nodes.size());
        }
        // Only a proven empty result can be reused, and only if BOTH inputs
        // are byte-identical. Recompute positive contacts on every occurrence.
        fill(recheck.begin(),recheck.end(),0);
        auto emit=[&](unsigned i,unsigned j,const Contact& c) {
            if (!c.pairs) return;
            recheck[i]=recheck[j]=1;
            cout<<i<<' '<<j<<' '<<c.pairs<<' '<<c.length*1000<<'\n';
        };
        // In an atlas the last label is the closed skin. Its internal
        // collisions are tested independently by IPC.
        if(atlas) for(unsigned i=0;i+1<np;i++) {
            if(!dirty[i]) continue;
            Contact c;
            g.visit<true>(g.roots[i],g.roots[i],c);
            emit(i,i,c);
        }
        // Unordered pairs of distinct structures, including cartilages.
        for(unsigned i=0;i<(bonePairs?np:nm);i++) for(unsigned j=i+1;j<np;j++) {
            if(!dirty[i] && !dirty[j]) continue;
            Contact c;
            g.visit(g.roots[i],g.roots[j],c);
            emit(i,j,c);
        }
        // The parent can checkpoint only a completed frame, including when
        // the survey is interrupted before the next input arrives.
        cout<<"-\n"<<flush;
    }
    return 0;
} catch (const exception& error) {
    cerr<<"Geometry scan failed: "<<error.what()<<'\n';
    return 1;
}
