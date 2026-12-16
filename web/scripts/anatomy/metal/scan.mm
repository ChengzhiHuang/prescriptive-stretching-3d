// Local Node-API bridge. Each worker owns its queue and one frame in flight.
// Never sent to a browser. The portable CPU scanner remains the reference.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <node_api.h>
#include <memory>
#include "layout.h"

namespace stretch {
using Buffer = id<MTLBuffer>;
using Kernel = id<MTLComputePipelineState>;
struct Params { Index layer, nf, base, maxPairs, cap, nv; };

struct Scanner {
    Layout layout;
    Params params;
    id<MTLCommandQueue> queue;
    id<MTLCommandBuffer> pending;
    Kernel validate, boxes, refit, tile, control, narrow;
    Buffer data[10]{};
    bool seed=true;
    double gpuMS=0;
    uint64_t frames=0, blocks=0, candidates=0, builds=0;

    Scanner(NSString* source, Layout&& input): layout(std::move(input)) {
        const Index nf=layout.queries.size(), nv=layout.aliases.size();
        params={0,nf,layout.base,16000000,2000000,nv};
        auto device=MTLCreateSystemDefaultDevice();
        require(device && device.hasUnifiedMemory,"This scan requires Apple unified-memory Metal");
        queue=[device newCommandQueue];
        require(queue!=nil,"Cannot create Metal queue");
        NSError* error=nil;
        MTLCompileOptions* options=[MTLCompileOptions new];
        options.fastMathEnabled=NO;
        auto lib=[device newLibraryWithSource:source options:options error:&error];
        if (!lib) throw std::runtime_error(error.localizedDescription.UTF8String ?: "Cannot compile Metal");
        auto compile=[&](NSString* name) {
            auto fn=[lib newFunctionWithName:name];
            require(fn!=nil,"Missing Metal function");
            NSError* failure=nil;
            auto k=[device newComputePipelineStateWithFunction:fn error:&failure];
            if (!k) throw std::runtime_error(failure.localizedDescription.UTF8String ?: "Invalid pipeline");
            return k;
        };
        validate=compile(@"validate");
        boxes=compile(@"boxes");
        refit=compile(@"refit");
        tile=compile(@"tile");
        control=compile(@"control");
        narrow=compile(@"exactCandidates");
        auto buf=[&](size_t n) {
            auto b=[device newBufferWithLength:n options:MTLResourceStorageModeShared];
            require(b!=nil,"Metal allocation failed");
            return b;
        };
        data[0]=buf(nv*sizeof(Vertex));
        data[1]=buf(nf*sizeof(Key));
        data[2]=buf(nf*32);
        data[3]=buf(params.base*2*32);
        data[4]=buf(params.maxPairs*8);
        data[5]=buf(32);
        data[7]=buf(params.cap*8);
        data[8]=buf(16);
        data[9]=buf(nv*sizeof(Index));
        std::memcpy(data[9].contents,layout.aliases.data(),nv*sizeof(Index));
    }

    void submit(const Vertex* pos) {
        if (seed) {
            // Never pass NaNs to nth_element. Later poses are checked by validate.
            for (Index i=0;i<params.nv;i++)
                require(std::abs(pos[i].x)<=100 && std::abs(pos[i].y)<=100 && std::abs(pos[i].z)<=100,
                        "Invalid seed position");
            layout.arrange(pos,static_cast<Key*>(data[1].contents));
            seed=false;
            builds++;
        }
        std::memcpy(data[0].contents,pos,params.nv*sizeof(Vertex));
        std::memset(data[5].contents,0,32);
        pending=[queue commandBuffer];
        auto enc=[pending computeCommandEncoder];
        require(pending && enc,"Metal command buffer unavailable");
        for (int i=0;i<10;i++) if (data[i]) [enc setBuffer:data[i] offset:0 atIndex:i];
        auto run=[&](Kernel k,Index n) {
            [enc setBytes:&params length:sizeof(params) atIndex:6];
            [enc setComputePipelineState:k];
            if (n) [enc dispatchThreads:MTLSizeMake(n,1,1) threadsPerThreadgroup:MTLSizeMake(min(128u,n),1,1)];
            else [enc dispatchThreadgroupsWithIndirectBuffer:data[8] indirectBufferOffset:0
                                      threadsPerThreadgroup:MTLSizeMake(128,1,1)];
        };
        run(validate,params.nv);
        run(boxes,params.base);
        for (params.layer=params.base/2;params.layer;params.layer>>=1) run(refit,params.layer);
        run(tile,(params.nf+Layout::width-1)/Layout::width);
        run(control,1);
        run(narrow,0);
        [enc endEncoding];
        [pending commit];
    }

    std::string complete() {
        if (!pending) return {};
        [pending waitUntilCompleted];
        if (pending.status!=MTLCommandBufferStatusCompleted)
            throw std::runtime_error(pending.error.localizedDescription.UTF8String ?: "Metal scan failed");
        gpuMS+=(pending.GPUEndTime-pending.GPUStartTime)*1000;
        pending=nil;
        const auto* count=static_cast<const Index*>(data[5].contents);
        require(!count[3],"Non-finite, out of range or inconsistent bound vertex");
        require(!count[2] && count[0]>0 && count[0]<=params.maxPairs && count[1]<=params.cap,
                "Metal traversal incomplete or candidate capacity exceeded");
        frames++;
        blocks+=count[0];
        candidates+=count[1];
        return layout.measure(static_cast<const Vertex*>(data[0].contents),count[1],
                              static_cast<const Index*>(data[7].contents));
    }
};

void ok(napi_status s) { require(s==napi_ok,"Bad scan argument"); }
template<typename T> const T* typed(napi_env env,napi_value value,size_t expected,size_t* actual=nullptr) {
    napi_typedarray_type type;
    void* data;
    size_t length;
    ok(napi_get_typedarray_info(env,value,&type,&length,&data,nullptr,nullptr));
    require(type==(std::is_same_v<T,float> ? napi_float32_array : napi_uint32_array) &&
            (actual || length==expected) && (!length || data),"Unexpected array type or length");
    if (actual) *actual=length;
    return static_cast<const T*>(data);
}

void dispose(napi_env, void* ptr, void*) {
    @autoreleasepool { delete static_cast<Scanner*>(ptr); }
}

enum Operation { Create, Submit, Finish, Stats };
template<Operation op> napi_value call(napi_env env,napi_callback_info info) {
    @autoreleasepool {
        try {
            napi_value args[6], out;
            size_t n=6;
            ok(napi_get_cb_info(env,info,&n,args,nullptr,nullptr));
            require(n==(op==Create ? 5 : op==Submit ? 2 : 1),"Invalid scan call");
            if constexpr (op==Create) {
                size_t length=0;
                ok(napi_get_value_string_utf8(env,args[0],nullptr,0,&length));
                std::string code(length+1,0);
                ok(napi_get_value_string_utf8(env,args[0],code.data(),code.size(),&length));
                auto h=typed<Index>(env,args[1],5);
                const Index nv=h[0], nf=h[1], nm=h[2], np=h[3];
                require(nv>0 && nv<10000000 && nf>0 && nf<10000000 && np>=2 && np<=nf &&
                        (!nm || nm<np-1) && !h[4],"Bad scan header");
                auto offsets=typed<Index>(env,args[2],np+1);
                auto faces=typed<Index>(env,args[3],nf*3);
                auto bind=typed<Index>(env,args[4],0,&length);
                require(length%6==0 && length<=nv*6,"Invalid binding count");
                auto scanner=std::make_unique<Scanner>([NSString stringWithUTF8String:code.c_str()],
                    Layout(nv,nf,np,!nm,offsets,faces,bind,length/6));
                ok(napi_create_external(env,scanner.get(),dispose,nullptr,&out));
                scanner.release();
            } else {
                void* ptr=nullptr;
                ok(napi_get_value_external(env,args[0],&ptr));
                require(ptr,"Missing scanner");
                auto& s=*static_cast<Scanner*>(ptr);
                if constexpr (op==Stats) {
                    ok(napi_create_object(env,&out));
                    auto field=[&](const char* name,double v) {
                        napi_value val;
                        ok(napi_create_double(env,v,&val));
                        ok(napi_set_named_property(env,out,name,val));
                    };
                    field("gpuMS",s.gpuMS); field("frames",s.frames); field("blocks",s.blocks);
                    field("candidates",s.candidates); field("builds",s.builds);
                } else {
                    auto result=s.complete();
                    if constexpr (op==Submit)
                        s.submit(reinterpret_cast<const Vertex*>(typed<float>(env,args[1],s.params.nv*3)));
                    else s.seed=true;
                    ok(napi_create_string_utf8(env,result.data(),result.size(),&out));
                }
            }
            return out;
        } catch (const std::exception& error) {
            napi_throw_error(env,nullptr,error.what());
            return nullptr;
        }
    }
}

napi_value init(napi_env env,napi_value exports) {
    const napi_property_descriptor methods[] = {
        {"create",nullptr,call<Create>,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"submit",nullptr,call<Submit>,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"finish",nullptr,call<Finish>,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"stats",nullptr,call<Stats>,nullptr,nullptr,nullptr,napi_default,nullptr}
    };
    if (napi_define_properties(env,exports,4,methods)!=napi_ok) return nullptr;
    return exports;
}
} // namespace stretch
NAPI_MODULE(stretch_scan, stretch::init)
