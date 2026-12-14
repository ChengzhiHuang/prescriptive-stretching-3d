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
static inline int project(Cage *c,double eta,int maxiter,double relax,int restart){
 Point *x=c->x; const u32 n=c->n, nt=c->nt;
 if(restart)for(u32 i=n;i<c->nv;i++) x[i]=c->seed[i];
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
 if(project(c,.01,700,1.18,1))return 1;
 // A severely compressed hip crease already needs the smaller margin.
 if(!compressed(c)&&project(c,.002,2000,1.02,1))return 2;
 if(project(c,.0005,5000,1.02,1))return 3;
 if(compressed(c)&&refine(c))return 7;
 if(project(c,.001,20000,1.16,1))return 4;
 if(project(c,.0002,12000,1.13,1))return 5;
 if(project(c,.00001,40000,1.17,1))return 6;
 return refine(c)?7:0;
}
