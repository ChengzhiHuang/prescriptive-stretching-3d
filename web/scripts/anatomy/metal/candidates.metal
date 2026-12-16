// Offline broad phase only. Input and AABB endpoints are the original float32
// coordinates. The CPU recomputes every possible crossing in double precision.
// Four faces per leaf. Traversal emits the lower triangle including the diagonal.
#include <metal_stdlib>
using namespace metal;

struct Box { float3 lo, hi; };
struct Tri { float3 a, b, c; };
struct Params { uint layer, nf, base, maxPairs, cap, nv; };
constant uint K = 4;

inline bool contact(Box a, Box b) { return all((a.lo <= b.hi) & (b.lo <= a.hi)); }
inline Box mergeB(Box a, Box b) { return {min(a.lo,b.lo), max(a.hi,b.hi)}; }
inline Tri tri(uint4 f, device const packed_float3* p) { return {p[f.x],p[f.y],p[f.z]}; }

// Equal bindings must still produce equal coordinates on *every* pose. If
// not, no contact result from this frame may be used. Bound determinant inputs.
kernel void validate(device const packed_float3* p [[buffer(0)]],
                     device const uint* aliases [[buffer(9)]],
                     device atomic_uint* cnt [[buffer(5)]],
                     uint i [[thread_position_in_grid]]) {
    float3 v = p[i];
    if (!all(abs(v) <= 100.0f) || !all(v == float3(p[aliases[i]])))
        atomic_store_explicit(cnt+3, 1, memory_order_relaxed);
}

kernel void boxes(device const packed_float3* p [[buffer(0)]], device const uint4* f [[buffer(1)]],
                  device Box* t [[buffer(2)]], device Box* tree [[buffer(3)]],
                  constant Params& c [[buffer(6)]], uint i [[thread_position_in_grid]]) {
    Box root = {float3(1e30f),float3(-1e30f)};
    for (uint x=i*K; x<min((i+1)*K,c.nf); ++x) {
        Tri v = tri(f[x],p);
        Box b = {min(v.a,min(v.b,v.c)),max(v.a,max(v.b,v.c))};
        t[x] = b;
        root = mergeB(root,b);
    }
    tree[c.base+i] = root;
}

kernel void refit(device Box* tree [[buffer(3)]], constant Params& c [[buffer(6)]],
                  uint i [[thread_position_in_grid]]) {
    uint j = c.layer+i;
    tree[j] = mergeB(tree[j*2],tree[j*2+1]);
}

kernel void tile(device const Box* tree [[buffer(3)]], device uint2* pairs [[buffer(4)]],
                 device atomic_uint* cnt [[buffer(5)]], constant Params& c [[buffer(6)]],
                 uint i [[thread_position_in_grid]]) {
    uint end = c.base+i;
    Box a = tree[end];
    uint q = 1;
    while (true) {
        if (contact(a,tree[q])) {
            if (q<c.base) { q*=2; continue; }
            uint slot = atomic_fetch_add_explicit(cnt,1,memory_order_relaxed);
            if (slot<c.maxPairs) pairs[slot] = uint2(i,q-c.base);
            else atomic_store_explicit(cnt+2,1,memory_order_relaxed);
            if (q==end) return;
        }
        // Advance to the next sibling or ascend past completed right children.
        q = (q+1)>>ctz(q+1);
        if (q<=1) {
            atomic_store_explicit(cnt+2,1,memory_order_relaxed);
            return; // failure to reach our own leaf
        }
    }
}

kernel void control(device const uint* cnt [[buffer(5)]], constant Params& c [[buffer(6)]],
                    device uint* args [[buffer(8)]]) {
    args[0] = (min(cnt[0],c.maxPairs)*K*K+127)/128;
    args[1] = args[2] = 1;
}

// Conservative orient3d sign, including rounding of input differences.
// Six triple products, each bounded by the product of the three max norms.
// 1.2e-5 exceeds 6*gamma(10) for binary32. A zero sign is *uncertain*,
// never proof of separation. Compile with fast math disabled.
inline float normInf(float3 v) { return max(max(abs(v.x),abs(v.y)),abs(v.z)); }
inline int orient(float3 a, float3 b, float3 c) {
    float d = dot(cross(a,b),c);
    float e = normInf(a)*normInf(b)*normInf(c)*0.000012f+1e-30f;
    return int(d>e)-int(d< -e);
}
inline bool split(int x, int y, int z) {
    return min(x,min(y,z))<0 && max(x,max(y,z))>0;
}
inline bool edge(float3 a, float3 b, Tri t) {
    float3 line = b-a;
    return !split(orient(line,t.a-a,t.b-a),orient(line,t.b-a,t.c-a),orient(line,t.c-a,t.a-a));
}
inline bool test(Tri a, Tri b) {
    int d = orient(a.b-a.a,a.c-a.a,b.a-a.a);
    int e = orient(a.b-a.a,a.c-a.a,b.b-a.a);
    int f = orient(a.b-a.a,a.c-a.a,b.c-a.a);
    if (abs(d+e+f)==3) return false;
    int x = orient(b.b-b.a,b.c-b.a,a.a-b.a);
    int y = orient(b.b-b.a,b.c-b.a,a.b-b.a);
    int z = orient(b.b-b.a,b.c-b.a,a.c-b.a);
    if (abs(x+y+z)==3) return false;
    return ((d!=e || !d) && edge(b.a,b.b,a)) || ((e!=f || !e) && edge(b.b,b.c,a)) ||
           ((f!=d || !f) && edge(b.c,b.a,a)) || ((x!=y || !x) && edge(a.a,a.b,b)) ||
           ((y!=z || !y) && edge(a.b,a.c,b)) || ((z!=x || !z) && edge(a.c,a.a,b));
}

// A shared vertex alone does not rule out a fold. An intersection ray
// needs a nonnegative null vector of [u v -x -y]. Opposite definite signs
// in its cofactors exclude such a ray. Rank-deficient cases go to the CPU.
inline bool commonPoint(float3 u, float3 v, float3 x, float3 y) {
    int d = orient(u,v,x), e = -orient(u,v,y), f = -orient(x,y,u), g = orient(x,y,v);
    return !(min(min(d,e),min(f,g))<0 && max(max(d,e),max(f,g))>0);
}

kernel void exactCandidates(device const packed_float3* p [[buffer(0)]], device const uint4* f [[buffer(1)]],
                            device const Box* t [[buffer(2)]], device const uint2* pairs [[buffer(4)]],
                            device atomic_uint* cnt [[buffer(5)]], constant Params& c [[buffer(6)]],
                            device uint2* output [[buffer(7)]], uint l [[thread_position_in_grid]]) {
    uint index = l/(K*K);
    if (index>=min(atomic_load_explicit(cnt,memory_order_relaxed),c.maxPairs)) return;
    uint2 group = pairs[index];
    uint i = group.x*K+(l/K)%K, j = group.y*K+(l%K);
    if (j>=i || i>=c.nf || !contact(t[i],t[j])) return;
    uint4 a = f[i], b = f[j];
    if (a.w && a.w==b.w) return; // IPC skin, or same standalone bone
    bool aa = any(a.xxx==b.xyz), ab = any(a.yyy==b.xyz), ac = any(a.zzz==b.xyz);
    uint n = uint(aa)+uint(ab)+uint(ac);
    if (n>=2) return; // shared edge, no transverse segment
    Tri A = tri(a,p), B = tri(b,p);
    bool keep;
    if (n) {
        float3 o = aa ? A.a : (ab ? A.b : A.c);
        uint key = aa ? a.x : (ab ? a.y : a.z);
        keep = commonPoint((aa ? A.b : A.a)-o,(ac ? A.b : A.c)-o,
                           (key==b.x ? B.b : B.a)-o,(key==b.z ? B.b : B.c)-o);
    } else keep = test(A,B);
    if (keep) {
        uint u = atomic_fetch_add_explicit(cnt+1,1,memory_order_relaxed);
        if (u<c.cap) output[u] = uint2(i,j);
        else atomic_store_explicit(cnt+2,1,memory_order_relaxed);
    }
}
