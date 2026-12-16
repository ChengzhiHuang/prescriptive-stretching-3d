// Offline-only atlas layout. Merge a triangle's *spatial query*, never its
// label. Restore every original face (including its winding) for measurement.
#pragma once
#include "../intersectionPredicates.h"
#include <array>
#include <cstring>
#include <map>
#include <numeric>
#include <sstream>
#include <stdexcept>
#include <vector>

namespace stretch {
using std::array;
using std::vector;
using Index = uint32_t;
using Key = array<Index,4>;
using Binding = array<Index,6>;

inline void require(bool test, const char* why) {
    if (!test) throw std::runtime_error(why);
}

struct Layout {
    static constexpr Index width = 4;
    struct TaggedFace { Face face; Index part; };
    struct Contact { unsigned pairs=0; double length=0; };
    vector<Index> aliases, start, perm;
    vector<Key> queries;
    vector<TaggedFace> parts;
    Index base = 1;
    bool bones;

    Layout(Index nv, Index nf, Index np, bool skeleton, const Index* offsets,
           const Index* indices, const Index* bindings, Index bound): bones(skeleton) {
        require(offsets[0]==0 && offsets[np]==nf && bound<=nv, "Bad layout");
        vector<Index> order(bound);
        std::iota(order.begin(),order.end(),0);
        aliases.resize(nv);
        std::iota(aliases.begin(),aliases.end(),0);
        if (bound) {
            vector<Binding> bind(bound);
            std::memcpy(bind.data(),bindings,bound*sizeof(Binding));
            std::sort(order.begin(),order.end(),[&](Index i, Index j) { return bind[i]<bind[j]; });
            for (Index i=1;i<bound;i++)
                if (bind[order[i]]==bind[order[i-1]]) aliases[order[i]]=aliases[order[i-1]];
        }
        order.resize(nf);
        std::iota(order.begin(),order.end(),0);
        vector<Key> keys(nf);
        vector<Index> label(nf);
        for (Index p=0;p<np;p++) {
            require(offsets[p]<offsets[p+1] && offsets[p+1]<=nf, "Empty or invalid structure");
            for (Index j=offsets[p];j<offsets[p+1];j++) {
                label[j]=p;
                auto& key=keys[j];
                for (int k=0;k<3;k++) {
                    Index v=indices[3*j+k];
                    require(v<nv,"Bad face index");
                    key[k]=aliases[v];
                }
                // Atlas checks include internal folds (0); skin-on-skin
                // belongs to IPC (1). Standalone contact checks are between
                // distinct bones (2+), with a separate fitted-bind test.
                key[3]=bones ? p+2 : Index(p==np-1);
                std::sort(key.begin(),key.begin()+3);
            }
        }
        std::sort(order.begin(),order.end(),[&](Index i, Index j){ return keys[i]<keys[j]; });
        parts.reserve(nf);
        for (Index i:order) {
            if (queries.empty() || keys[i]!=queries.back()) {
                start.push_back(parts.size());
                queries.push_back(keys[i]);
            }
            parts.push_back({{indices[3*i],indices[3*i+1],indices[3*i+2]},label[i]});
        }
        start.push_back(nf);
        while (base*width<queries.size()) base*=2;
        perm.resize(queries.size());
        std::iota(perm.begin(),perm.end(),0);
    }

    void partition(const vector<Vertex>& pts, Index first, Index end) {
        if (end-first<=width) return;
        Box box{pts[perm[first]],pts[perm[first]]};
        for (Index i=first+1;i<end;i++) box.include(pts[perm[i]]);
        Point d=Point(box.hi)-Point(box.lo);
        int k=d.x>d.y ? 0 : 1;
        if (d.z>d[k]) k=2;
        Index m=first+width*((end-first+width-1)/width/2);
        std::nth_element(perm.begin()+first,perm.begin()+m,perm.begin()+end,
            [&](Index i,Index j){ return Point(pts[i])[k]<Point(pts[j])[k]; });
        partition(pts,first,m);
        partition(pts,m,end);
    }

    // Seed neighbourhoods from this exercise. Bounds are refit on every
    // frame, even when the permutation stays unchanged.
    void arrange(const Vertex* pos, Key* sorted) {
        vector<Vertex> pts;
        pts.reserve(queries.size());
        for (auto& f:queries) {
            Point a=Point(pos[f[0]])+Point(pos[f[1]])+Point(pos[f[2]]);
            pts.push_back({float(a.x),float(a.y),float(a.z)});
        }
        partition(pts,0,pts.size());
        for (Index i=0;i<perm.size();i++) sorted[i]=queries[perm[i]];
    }

    std::string measure(const Vertex* pos, Index count, const Index* pairs) const {
        std::map<std::pair<Index,Index>,Contact> hits;
        auto tri=[&](Face f)->Triangle { return {{pos[f.a],pos[f.b],pos[f.c]}}; };
        for (Index i=0;i<count;i++) {
            Index a=pairs[i*2], b=pairs[i*2+1];
            require(a<perm.size() && b<a,"Invalid spatial pair");
            a=perm[a]; b=perm[b];
            for (Index x=start[a];x<start[a+1];x++) for (Index y=start[b];y<start[b+1];y++) {
                const TaggedFace& u=parts[x];
                const TaggedFace& v=parts[y];
                if (bones && u.part==v.part) continue;
                const TaggedFace& s=u.part<=v.part ? u : v;
                const TaggedFace& t=u.part<=v.part ? v : u;
                double line=bones ? alignedCrossing(tri(s.face),tri(t.face)) : crossing(tri(s.face),tri(t.face));
                if (line>(bones ? 0.0 : 1e-9)) {
                    auto& hit=hits[{s.part,t.part}];
                    hit.pairs++;
                    hit.length+=line;
                }
            }
        }
        if (hits.empty()) return "-\n";
        std::ostringstream result;
        for (const auto& [id,hit]:hits)
            result<<id.first<<' '<<id.second<<' '<<hit.pairs<<' '<<hit.length*1000<<'\n';
        return result.str()+"-\n";
    }
};
} // namespace stretch
