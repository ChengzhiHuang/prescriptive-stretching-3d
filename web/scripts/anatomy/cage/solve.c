// Shared native / Wasm evaluator. No heap allocations during a pose.
enum { EDGE_A=7418, EDGE_B=24064 };
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned char u8;
typedef struct { double x,y,z; } Point;
static inline Point add(Point a, Point b) { return (Point){a.x+b.x,a.y+b.y,a.z+b.z}; }
static inline Point sub(Point a, Point b) { return (Point){a.x-b.x,a.y-b.y,a.z-b.z}; }
static inline Point mul(Point a,double b) { return (Point){a.x*b,a.y*b,a.z*b}; }
static inline double dot(Point a,Point b) { return a.x*b.x+a.y*b.y+a.z*b.z; }
static inline Point cross(Point a,Point b) { return (Point){a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x}; }
typedef struct {
 u32 n, nv, nt;
 Point *rest,*x,*seed,*solution;
 u16 *tet,*perm,*li,*ri;
 u32 *lp,*rp,*adj,*first,*visit,*curr,*next;
 float *lv,*rv;
 double *diag,*det;
 u32 *alt_first,*alt_adj,*seen;u16 *expanded;u32 parents[4];
 u8 *regions;
} Cage;
static inline double jacobian(Point *x,const u16 *t){
 Point a=x[t[0]],b=sub(x[t[1]],a),c=sub(x[t[2]],a),d=sub(x[t[3]],a);
 return dot(b,cross(c,d));
}
#ifdef __wasm__
extern char __heap_base;
u8 *base(void){return (u8*)&__heap_base;}
#endif

static void compact(Cage *c){
 const u32 nv=c->nv,nt=c->nt;
 for(u32 i=1;i<=nv;i++) c->first[i]+=c->first[i-1];
 for(u32 i=nt;i>0;i--){
  u16 *t=c->tet+(i-1)*4;
  for(int k=0;k<4;k++) c->adj[--c->first[t[k]]]=i-1;
 }
}

// The adaptive edge is fixed, so its alternate adjacency is reusable.
static void prepare_split(Cage *c){
 u32 nv=c->nv,nt=c->nt;
 u16 *base=c->tet;
 u16 *expanded=c->expanded;
 u32 count=nt;
 for(u32 i=0;i<nt;i++){
  int a=-1,b=-1;
  for(int k=0;k<4;k++){
   u16 v=base[i*4+k];expanded[i*4+k]=v;
   if(v==EDGE_A)a=k;
   if(v==EDGE_B)b=k;
  }
  if(a>=0&&b>=0){
   for(int k=0;k<4;k++)expanded[count*4+k]=base[i*4+k];
   expanded[i*4+a]=nv;expanded[count*4+b]=nv;
   c->parents[count-nt]=i;c->det[count]=c->det[i]*.5;
   count++;
  }
 }
 u32 *first=c->first,*adj=c->adj;
 c->first=c->alt_first;c->adj=c->alt_adj;
 c->tet=expanded;c->nv++;c->nt=count;
 for(u32 i=0;i<=c->nv;i++)c->first[i]=0;
 for(u32 i=0;i<4*count;i++)c->first[expanded[i]]++;
 compact(c);
 c->tet=base;c->nv=nv;c->nt=nt;
 c->first=first;c->adj=adj;
}

// The model starts with 8 unsigned words. Align each array to eight bytes.
Point *initialize(u8 *data) {
 const u32 *head=(u32*)data;
 u32 n=head[0],nv=head[1],nt=head[2],nl=head[3],nr=head[4],m=nv-n;
 u8 *p=data+32;
 Cage *c=(Cage*)p;p+=256;
 c->n=n;c->nv=nv;c->nt=nt;
 #define TAKE(field,type,count) c->field=(type*)p; p+=((count)*sizeof(type)+7)&~7u
 TAKE(rest,Point,nv); TAKE(tet,u16,4*nt); TAKE(perm,u16,m);
 TAKE(lp,u32,m+1); TAKE(li,u16,nl); TAKE(lv,float,nl);
 TAKE(rp,u32,m+1); TAKE(ri,u16,nr); TAKE(rv,float,nr); TAKE(diag,double,m);
 if(!head[6]||head[6]>head[5]-(u32)(p-data))return 0;
 c->regions=p;p+=head[6];
 TAKE(x,Point,nv+1); TAKE(seed,Point,nv); TAKE(solution,Point,m);
 TAKE(det,double,nt+4); TAKE(first,u32,nv+2); TAKE(adj,u32,4*(nt+4));
 TAKE(visit,u32,nt+4); TAKE(curr,u32,nt+4); TAKE(next,u32,nt+4);
 TAKE(expanded,u16,4*(nt+4)); TAKE(alt_first,u32,nv+2); TAKE(alt_adj,u32,4*(nt+4));
 TAKE(seen,u32,m+1);
 #undef TAKE
 if ((u32)(p-data)>head[5] || sizeof(Cage)>256) return 0;
 for(u32 i=0;i<=nv;i++)c->first[i]=0;
 u32 star=0;
 for(u32 i=0;i<nt;i++){
  u16 *t=c->tet+i*4;
  int mask=0;
  for(int k=0;k<4;k++){
   if(t[k]>=nv)return 0;
   if(t[k]==EDGE_A)mask|=1;
   if(t[k]==EDGE_B)mask|=2;
   c->first[t[k]]++;
  }
  c->det[i]=jacobian(c->rest,t);
  if (!(c->det[i]>0)) return 0;
  if(mask==3)star++;
 }
 if(star!=4||nt<=112141)return 0;
 compact(c);
 prepare_split(c);
 return c->x;
}
static void harmonic(Cage *c){
 Point *seed=c->seed,*z=c->solution;
 const u32 n=c->n,m=c->nv-n;
 for(u32 i=0;i<n;i++) seed[i]=sub(c->x[i],c->rest[i]);
 for(u32 i=0;i<m;i++){
  Point rhs={0,0,0};
  for(u32 j=c->rp[i];j<c->rp[i+1];j++)rhs=add(rhs,mul(seed[c->ri[j]],c->rv[j]));
  z[i]=rhs;
 }
 // The symmetric factorization shares the sparsity and coefficients of
 // the forward and backward solves. Both are in elimination order.
 for(u32 i=0;i<m;i++){
  Point a=z[i];
  for(u32 j=c->lp[i];j<c->lp[i+1];j++){
   u16 r=c->li[j];
   z[r]=sub(z[r],mul(a,c->lv[j]));
  }
 }
 for(u32 i=m;i>0;){
  --i;
  Point a=mul(z[i],c->diag[i]);
  for(u32 j=c->lp[i];j<c->lp[i+1];j++) a=sub(a,mul(z[c->li[j]],c->lv[j]));
  z[i]=a;
  u32 r=n+c->perm[i];
  seed[r]=add(c->rest[r],a);
 }
}
// Project the integrated volume of each region using the gradient of
// its weighted tetrahedral determinants. The harmonic solve has finished,
// so reuse its scratch buffer. Boundary nodes never enter the update.
typedef struct {u16 t[4];float w;} Mass;
typedef struct {u32 cells,points;double target;} Region;
static inline double constrain(Cage *c, u8 **start, int arms){
 Point *x=c->x,*g=c->solution;
 u8 *r=*start;
 double worst=0;
 for(int area=0;area<(arms?18:16);area++){
  Region *set=(Region*)r;
  Mass *m=(Mass*)(r+16);
  u16 *free=(u16*)(m+set->cells);
  r=(u8*)free+(2*set->points);
  r=(u8*)(((unsigned long)r+7)&~7ul);
  for(u32 k=0;k<set->points;k++)g[free[k]-c->n]=(Point){0,0,0};
  double val=0;
  for(u32 k=0;k<set->cells;k++){
   u16 *t=m[k].t;
   Point a=x[t[0]],b=sub(x[t[1]],a),d=sub(x[t[2]],a),e=sub(x[t[3]],a);
   Point ga=mul(cross(d,e),m[k].w),gb=mul(cross(e,b),m[k].w),gc=mul(cross(b,d),m[k].w);
   val+=dot(b,ga);
   if(t[0]>=c->n){int j=t[0]-c->n;g[j]=sub(g[j],add(add(ga,gb),gc));}
   if(t[1]>=c->n){int j=t[1]-c->n;g[j]=add(g[j],ga);}
   if(t[2]>=c->n){int j=t[2]-c->n;g[j]=add(g[j],gb);}
   if(t[3]>=c->n){int j=t[3]-c->n;g[j]=add(g[j],gc);}
  }
  // The reference lattice predates shoulder restoration. The new neutral
  // boundary expands the deltoid ~1.76x, the arm ~1.04x. Retain part of
  // that extra space for gliding at the humeral head. Long bones keep 1x.
  double target=set->target*(arms?1.:area<2?1.55:area<4?1.04:1.);
  double err=target-val;
  double frac=__builtin_fabs(err/target);
  if(frac>worst)worst=frac;
  if(frac<.004)continue;
  double norm=1e-30;
  for(u32 k=0;k<set->points;k++){
    u32 i=free[k]-c->n; norm+=dot(g[i],g[i]);
  }
  double scale=err/norm*(arms?1.1:.89);
  for(u32 k=0;k<set->points;k++){
   u32 j=free[k];Point delta=mul(g[j-c->n],scale);double len=dot(delta,delta);
   if(len>.0001) delta=mul(delta,.01/__builtin_sqrt(len));
   x[j]=add(x[j],delta);
  }
 }
 *start=r;
 return worst;
}

// Alternate arm material volume constraints with a local positive
// Jacobian projection. Internal nodes alone are movable. The full-body
// positivity test below is always the final constraint, including retries.
static void stabilizeArms(Cage *c, u8 *regions){
 Point *x=c->x;
 const u32 n=c->n;
 for(int pass=0;pass<5;pass++){
  u8 *end=regions;
  constrain(c,&end,1);
  const u32 *ring=(const u32*)end;
  for(int iter=0;iter<2;iter++){
   for(u32 j=1;j<=ring[0];j++){
    u32 i=ring[j];
    const u16 *t=c->tet+4*i;
    Point a=x[t[0]],b=sub(x[t[1]],a),d=sub(x[t[2]],a),e=sub(x[t[3]],a);
    Point g[4];g[1]=cross(d,e);
    double val=dot(b,g[1]),limit=.02*c->det[i];
    if(val>limit)continue;
    g[2]=cross(e,b);g[3]=cross(b,d);
    g[0]=mul(add(add(g[1],g[2]),g[3]),-1);
    double norm=1e-36;
    for(int k=0;k<4;k++)if(t[k]>=n)norm+=dot(g[k],g[k]);
    double scale=1.05*(1.1*limit-val)/norm;
    for(int k=0;k<4;k++)if(t[k]>=n){
     u32 v=t[k];x[v]=add(x[v],mul(g[k],scale));
    }
   }
  }
 }
}

static inline int project(Cage *c,double eta,int maxiter,double relax,int restart){
 Point *x=c->x; const u32 n=c->n, nt=c->nt;
 // The first pass starts from this pose's constrained solution and clears
 // seen. A retry is local to this solve. Keep nodes that settled during the
 // first 100 sweeps at the tighter margin. Restart only the late movers
 // from their seed so a hip crease cannot also flatten the fingers. Every
 // retry rechecks the entire cage, including edges between the two sets.
 if(restart)for(u32 i=n;i<c->nv;i++) if(c->seen[i-n]>100) x[i]=c->seed[i];
 u32 *seen=c->seen;
 for(u32 i=n;i<c->nv;i++)seen[i-n]=0;
 for(u32 i=0;i<nt;i++) c->visit[i]=0;
 u32 *curr=c->curr,*next=c->next,count=nt;
 for(u32 pass=1;pass<=(u32)maxiter;pass++){
  u32 modified=0;
  for(u32 id=0;id<count;id++){
   u32 i=pass==1?id:curr[id];
   const u16 *t=c->tet+4*i;
   Point a=x[t[0]],b=sub(x[t[1]],a),d=sub(x[t[2]],a),e=sub(x[t[3]],a);
   Point g[4];g[1]=cross(d,e);
   double val=dot(b,g[1]),limit=eta*c->det[i];
   if(val>limit)continue;
   g[2]=cross(e,b);g[3]=cross(b,d);
   g[0]=mul(add(add(g[1],g[2]),g[3]),-1);
   double norm=1e-36;
   for(int k=0;k<4;k++)if(t[k]>=n)norm+=dot(g[k],g[k]);
   double scale=relax*(1.1*limit-val)/norm;
   for(int k=0;k<4;k++)if(t[k]>=n){
    u32 v=t[k];x[v]=add(x[v],mul(g[k],scale));
    // Preserve queue order: every cell incident on v was already queued
    // when the first constraint moved v in this pass.
    if(seen[v-n]==pass) continue;
    seen[v-n]=pass;
    for(u32 z=c->first[v];z<c->first[v+1];z++){
     u32 j=c->adj[z];if(c->visit[j]!=pass){next[modified++]=j;c->visit[j]=pass;}
    }
   }
  }
  if (!modified) return 1;
  u32 *tmp=curr;curr=next;next=tmp;count=modified;
 }
 for(u32 k=0;k<count;k++){
  u32 i=curr[k];
  if (!(jacobian(x,c->tet+4*i)>0)) return 0;
 }
 return 1;
}
// Emergency conforming split for the deepest hip compression. Only the
// four cells sharing this edge are bisected; all prescribed points stay fixed.
static int refine(Cage *c){
 u32 nv=c->nv,nt=c->nt;
 u32 *first=c->first,*adj=c->adj;
 u16 *base=c->tet;
 c->first=c->alt_first;c->adj=c->alt_adj;
 c->tet=c->expanded;c->nv++;c->nt+=4;
 for(u32 k=0;k<4;k++)c->det[c->parents[k]]*=.5;
 c->x[nv]=mul(add(c->x[EDGE_A],c->x[EDGE_B]),.5);
 int ok=project(c,.0005,2000,1.18,0)
       ||project(c,.0001,3000,1.18,0)
       ||project(c,.00001,3000,1.18,0);
 c->tet=base;c->nv=nv;c->nt=nt;
 c->first=first;c->adj=adj;
 for(u32 k=0;k<4;k++)c->det[c->parents[k]]*=2.;
 return ok;
}

static inline int compressed(Cage *c){
 return jacobian(c->x,c->tet+4*112139)<0||jacobian(c->x,c->tet+4*112141)<0;
}
int solve(u8 *data){
 Cage *c=(Cage*)(data+32);
 harmonic(c);
 // Two ordered constraint sweeps suffice. Keep the resulting seed across
 // all retries, including deep folds. The positive-cell pass has final say.
 for(u32 i=c->n;i<c->nv;i++)c->x[i]=c->seed[i];
 u8 *arms=c->regions;
 if(constrain(c,&arms,0)>=.01){
  arms=c->regions;
  constrain(c,&arms,0);
 }
 stabilizeArms(c,arms);
 for(u32 i=c->n;i<c->nv;i++)c->seed[i]=c->x[i];
 if(project(c,.01,700,1.18,0))return 1;
 // A severely compressed hip crease already needs the smaller margin.
 if(!compressed(c)&&project(c,.002,2000,1.02,1))return 2;
 if(project(c,.0005,5000,1.02,1))return 3;
 if(compressed(c)&&refine(c))return 7;
 if(project(c,.001,20000,1.16,1))return 4;
 if(project(c,.0002,12000,1.13,1))return 5;
 if(project(c,.00001,40000,1.17,1))return 6;
 return refine(c)?7:0;
}

// Map unique contact vertices once before expanding the shared boundaries.
// Keep the order of operations in TissueCage.map, including the dyadic grid.
// floor(x+0.5) agrees with Math.round except immediately below +0.5.
static inline float rounded(double x){
 const double s=x*8388608.;
 double y=__builtin_floor(s+.5);
 return (float)((s==.49999999999999994?0.:y)/8388608.);
}
void deform(const Point *p,const u16 *nodes,const float *weights,float *out,u32 count){
 for(u32 i=0;i<count;i++,nodes+=4,weights+=4,out+=3){
  Point a=mul(p[nodes[0]],weights[0]),b=mul(p[nodes[1]],weights[1]);
  Point d=mul(p[nodes[2]],weights[2]),e=mul(p[nodes[3]],weights[3]);
  Point q=add(add(add(a,b),d),e);
  out[0]=rounded(q.x);out[1]=rounded(q.y);out[2]=rounded(q.z);
 }
}
