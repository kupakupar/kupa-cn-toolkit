// Kupa MT Engine — Dedicated Ultra-Fast Local Translation Runtime (C++20, Zero External Deps)
//
// Engineering Architecture:
//  - Zero-reparse CUDA VMM Hot-Swap Sleep/Wake:
//      * L1 Sleep (--sleep-idle-seconds, default 60s): unmaps & releases 100% of model+KV VRAM (~10 ms)
//        while keeping GGUF metadata, 120K tokenizer & fixed GPU virtual addresses intact.
//      * Wake: remaps physical VRAM to identical VA + PCIe DMA from host shadow (~70 ms pinned / ~130 ms pageable)
//        and recreates lightweight llama_context (~15 ms).
//      * L2 Deep Exit (--exit-idle-seconds, default 3600s): exits cleanly after long idle to release host RAM.
//  - Lock-Step Multi-Sequence GPU Batching (POST /v1/translate-batch) + OpenAI-compatible POST /v1/chat/completions
//  - Exact Hy-MT3 / Hy-MT2 native chat template (<｜hy_begin▁of▁sentence｜><｜hy_User｜>...<｜hy_Assistant｜>)
//  - Loopback-only HTTP/1.1 (127.0.0.1), BELOW_NORMAL process priority, parent-PID watchdog (zero orphans).

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "llama.h"
#include "ggml-backend.h"
#include "ggml-backend-impl.h"

#pragma comment(lib, "ws2_32.lib")

// ============================================================================
// 1. Dynamic NVIDIA CUDA Driver API (nvcuda.dll — ships with NVIDIA driver)
// ============================================================================
typedef int CUresult;
typedef int CUdevice;
typedef void* CUcontext;
typedef uint64_t CUdeviceptr;
typedef uint64_t CUmemGenericAllocationHandle;

struct CUmemLocation {
    int type; // 1 = CU_MEM_LOCATION_TYPE_DEVICE
    int id;
};
struct CUmemAllocationProp {
    int type; // 1 = CU_MEM_ALLOCATION_TYPE_PINNED
    int requestedHandleTypes;
    CUmemLocation location;
    void* win32HandleMetaData;
    struct {
        unsigned char compressionType;
        unsigned char gpuDirectRDMACapable;
        unsigned short usage;
        unsigned char reserved[4];
    } allocFlags;
};
struct CUmemAccessDesc {
    CUmemLocation location;
    int flags; // 3 = CU_MEM_ACCESS_FLAGS_PROT_READWRITE
};

struct CudaDriverApi {
    HMODULE mod = nullptr;
    CUresult(__stdcall* cuInit)(unsigned int) = nullptr;
    CUresult(__stdcall* cuDeviceGet)(CUdevice*, int) = nullptr;
    CUresult(__stdcall* cuDevicePrimaryCtxRetain)(CUcontext*, CUdevice) = nullptr;
    CUresult(__stdcall* cuDevicePrimaryCtxRelease)(CUdevice) = nullptr;
    CUresult(__stdcall* cuCtxSetCurrent)(CUcontext) = nullptr;
    CUresult(__stdcall* cuCtxSynchronize)() = nullptr;
    CUresult(__stdcall* cuMemGetAllocationGranularity)(size_t*, const CUmemAllocationProp*, int) = nullptr;
    CUresult(__stdcall* cuMemAddressReserve)(CUdeviceptr*, size_t, size_t, CUdeviceptr, uint64_t) = nullptr;
    CUresult(__stdcall* cuMemAddressFree)(CUdeviceptr, size_t) = nullptr;
    CUresult(__stdcall* cuMemCreate)(CUmemGenericAllocationHandle*, size_t, const CUmemAllocationProp*, uint64_t) = nullptr;
    CUresult(__stdcall* cuMemRelease)(CUmemGenericAllocationHandle) = nullptr;
    CUresult(__stdcall* cuMemMap)(CUdeviceptr, size_t, size_t, CUmemGenericAllocationHandle, uint64_t) = nullptr;
    CUresult(__stdcall* cuMemUnmap)(CUdeviceptr, size_t) = nullptr;
    CUresult(__stdcall* cuMemSetAccess)(CUdeviceptr, size_t, const CUmemAccessDesc*, size_t) = nullptr;
    CUresult(__stdcall* cuMemHostAlloc)(void**, size_t, unsigned int) = nullptr;
    CUresult(__stdcall* cuMemFreeHost)(void*) = nullptr;
    CUresult(__stdcall* cuMemcpyHtoD)(CUdeviceptr, const void*, size_t) = nullptr;
    CUresult(__stdcall* cuMemcpyDtoH)(void*, CUdeviceptr, size_t) = nullptr;
    CUresult(__stdcall* cuMemGetInfo)(size_t*, size_t*) = nullptr;

    bool ok = false;
    CUdevice dev = 0;
    CUcontext ctx = nullptr;
    size_t granularity = 2 * 1024 * 1024;

    bool init() {
        mod = LoadLibraryA("nvcuda.dll");
        if (!mod) return false;
#define LOAD_CU(field, name) field = reinterpret_cast<decltype(field)>(GetProcAddress(mod, name))
        LOAD_CU(cuInit, "cuInit");
        LOAD_CU(cuDeviceGet, "cuDeviceGet");
        LOAD_CU(cuDevicePrimaryCtxRetain, "cuDevicePrimaryCtxRetain");
        LOAD_CU(cuDevicePrimaryCtxRelease, "cuDevicePrimaryCtxRelease");
        LOAD_CU(cuCtxSetCurrent, "cuCtxSetCurrent");
        LOAD_CU(cuCtxSynchronize, "cuCtxSynchronize");
        LOAD_CU(cuMemGetAllocationGranularity, "cuMemGetAllocationGranularity");
        LOAD_CU(cuMemAddressReserve, "cuMemAddressReserve");
        LOAD_CU(cuMemAddressFree, "cuMemAddressFree");
        LOAD_CU(cuMemCreate, "cuMemCreate");
        LOAD_CU(cuMemRelease, "cuMemRelease");
        LOAD_CU(cuMemMap, "cuMemMap");
        LOAD_CU(cuMemUnmap, "cuMemUnmap");
        LOAD_CU(cuMemSetAccess, "cuMemSetAccess");
        LOAD_CU(cuMemHostAlloc, "cuMemHostAlloc");
        LOAD_CU(cuMemFreeHost, "cuMemFreeHost");
        LOAD_CU(cuMemcpyHtoD, "cuMemcpyHtoD_v2");
        LOAD_CU(cuMemcpyDtoH, "cuMemcpyDtoH_v2");
        LOAD_CU(cuMemGetInfo, "cuMemGetInfo_v2");
#undef LOAD_CU
        if (!cuInit || !cuDeviceGet || !cuDevicePrimaryCtxRetain || !cuCtxSetCurrent ||
            !cuMemGetAllocationGranularity || !cuMemAddressReserve || !cuMemAddressFree ||
            !cuMemCreate || !cuMemRelease || !cuMemMap || !cuMemUnmap || !cuMemSetAccess ||
            !cuMemcpyHtoD || !cuMemcpyDtoH) {
            return false;
        }
        if (cuInit(0) != 0) return false;
        if (cuDeviceGet(&dev, 0) != 0) return false;
        if (cuDevicePrimaryCtxRetain(&ctx, dev) != 0) return false;
        if (cuCtxSetCurrent(ctx) != 0) return false;
        CUmemAllocationProp prop{};
        prop.type = 1;
        prop.location.type = 1;
        prop.location.id = dev;
        size_t g = 0;
        if (cuMemGetAllocationGranularity(&g, &prop, 0) == 0 && g > 0) {
            granularity = g;
        }
        ok = true;
        return true;
    }

    bool bind_ctx() const {
        return ok && cuCtxSetCurrent(ctx) == 0;
    }
};

static CudaDriverApi g_cu;

// ============================================================================
// 2. Dynamic llama.dll / ggml-base.dll / ggml-cuda.dll Function Table
// ============================================================================
struct LlamaApi {
    HMODULE hGgmlBase = nullptr;
    HMODULE hGgml = nullptr;
    HMODULE hGgmlCuda = nullptr;
    HMODULE hLlama = nullptr;

    void (*ggml_backend_load_all_from_path)(const char*) = nullptr;
    ggml_backend_buffer_type_t (*ggml_backend_cuda_buffer_type)(int) = nullptr;

    void (*llama_backend_init)(void) = nullptr;
    void (*llama_backend_free)(void) = nullptr;
    void (*llama_log_set)(ggml_log_callback, void*) = nullptr;
    struct llama_model_params (*llama_model_default_params)(void) = nullptr;
    struct llama_context_params (*llama_context_default_params)(void) = nullptr;
    struct llama_sampler_chain_params (*llama_sampler_chain_default_params)(void) = nullptr;

    struct llama_model* (*llama_model_load_from_file)(const char*, struct llama_model_params) = nullptr;
    void (*llama_model_free)(struct llama_model*) = nullptr;
    const struct llama_vocab* (*llama_model_get_vocab)(const struct llama_model*) = nullptr;
    const char* (*llama_model_chat_template)(const struct llama_model*, const char*) = nullptr;

    struct llama_context* (*llama_init_from_model)(struct llama_model*, struct llama_context_params) = nullptr;
    void (*llama_free)(struct llama_context*) = nullptr;
    llama_memory_t (*llama_get_memory)(const struct llama_context*) = nullptr;
    void (*llama_memory_clear)(llama_memory_t, bool) = nullptr;

    int32_t (*llama_tokenize)(const struct llama_vocab*, const char*, int32_t, llama_token*, int32_t, bool, bool) = nullptr;
    int32_t (*llama_token_to_piece)(const struct llama_vocab*, llama_token, char*, int32_t, int32_t, bool) = nullptr;
    bool (*llama_vocab_is_eog)(const struct llama_vocab*, llama_token) = nullptr;
    int32_t (*llama_chat_apply_template)(const char*, const struct llama_chat_message*, size_t, bool, char*, int32_t) = nullptr;

    struct llama_batch (*llama_batch_init)(int32_t, int32_t, int32_t) = nullptr;
    void (*llama_batch_free)(struct llama_batch) = nullptr;
    int32_t (*llama_decode)(struct llama_context*, struct llama_batch) = nullptr;

    struct llama_sampler* (*llama_sampler_chain_init)(struct llama_sampler_chain_params) = nullptr;
    void (*llama_sampler_chain_add)(struct llama_sampler*, struct llama_sampler*) = nullptr;
    void (*llama_sampler_free)(struct llama_sampler*) = nullptr;
    struct llama_sampler* (*llama_sampler_init_penalties)(int32_t, float, float, float) = nullptr;
    struct llama_sampler* (*llama_sampler_init_top_k)(int32_t) = nullptr;
    struct llama_sampler* (*llama_sampler_init_top_p)(float, size_t) = nullptr;
    struct llama_sampler* (*llama_sampler_init_temp)(float) = nullptr;
    struct llama_sampler* (*llama_sampler_init_dist)(uint32_t) = nullptr;
    struct llama_sampler* (*llama_sampler_init_greedy)(void) = nullptr;
    llama_token (*llama_sampler_sample)(struct llama_sampler*, struct llama_context*, int32_t) = nullptr;

    bool load(const std::wstring& binDir, const std::wstring& extraDllDir) {
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_USER_DIRS);
        AddDllDirectory(binDir.c_str());
        if (!extraDllDir.empty()) AddDllDirectory(extraDllDir.c_str());

        hGgmlBase = LoadLibraryW((binDir + L"\\ggml-base.dll").c_str());
        hGgml = LoadLibraryW((binDir + L"\\ggml.dll").c_str());
        hLlama = LoadLibraryW((binDir + L"\\llama.dll").c_str());
        if (!hGgmlBase || !hGgml || !hLlama) {
            fprintf(stderr, "[kupa-mt] Failed to load core DLLs (err=%lu)\n", GetLastError());
            return false;
        }
#define LOAD_SYM(mod, fn) fn = reinterpret_cast<decltype(fn)>(GetProcAddress(mod, #fn))
        LOAD_SYM(hGgml, ggml_backend_load_all_from_path);
        LOAD_SYM(hLlama, llama_backend_init);
        LOAD_SYM(hLlama, llama_backend_free);
        LOAD_SYM(hLlama, llama_log_set);
        LOAD_SYM(hLlama, llama_model_default_params);
        LOAD_SYM(hLlama, llama_context_default_params);
        LOAD_SYM(hLlama, llama_sampler_chain_default_params);
        LOAD_SYM(hLlama, llama_model_load_from_file);
        LOAD_SYM(hLlama, llama_model_free);
        LOAD_SYM(hLlama, llama_model_get_vocab);
        LOAD_SYM(hLlama, llama_model_chat_template);
        LOAD_SYM(hLlama, llama_init_from_model);
        LOAD_SYM(hLlama, llama_free);
        LOAD_SYM(hLlama, llama_get_memory);
        LOAD_SYM(hLlama, llama_memory_clear);
        LOAD_SYM(hLlama, llama_tokenize);
        LOAD_SYM(hLlama, llama_token_to_piece);
        LOAD_SYM(hLlama, llama_vocab_is_eog);
        LOAD_SYM(hLlama, llama_chat_apply_template);
        LOAD_SYM(hLlama, llama_batch_init);
        LOAD_SYM(hLlama, llama_batch_free);
        LOAD_SYM(hLlama, llama_decode);
        LOAD_SYM(hLlama, llama_sampler_chain_init);
        LOAD_SYM(hLlama, llama_sampler_chain_add);
        LOAD_SYM(hLlama, llama_sampler_free);
        LOAD_SYM(hLlama, llama_sampler_init_penalties);
        LOAD_SYM(hLlama, llama_sampler_init_top_k);
        LOAD_SYM(hLlama, llama_sampler_init_top_p);
        LOAD_SYM(hLlama, llama_sampler_init_temp);
        LOAD_SYM(hLlama, llama_sampler_init_dist);
        LOAD_SYM(hLlama, llama_sampler_init_greedy);
        LOAD_SYM(hLlama, llama_sampler_sample);
#undef LOAD_SYM
        if (!ggml_backend_load_all_from_path || !llama_backend_init || !llama_model_load_from_file ||
            !llama_init_from_model || !llama_decode || !llama_tokenize || !llama_token_to_piece ||
            !llama_vocab_is_eog || !llama_sampler_chain_init || !llama_sampler_sample) {
            fprintf(stderr, "[kupa-mt] Missing required llama.dll exports\n");
            return false;
        }
        return true;
    }

    void resolve_cuda_module() {
        hGgmlCuda = GetModuleHandleW(L"ggml-cuda.dll");
        if (hGgmlCuda) {
            ggml_backend_cuda_buffer_type = reinterpret_cast<decltype(ggml_backend_cuda_buffer_type)>(
                GetProcAddress(hGgmlCuda, "ggml_backend_cuda_buffer_type"));
        }
    }
};

static LlamaApi g_api;

// ============================================================================
// 3. CUDA VMM Hot-Swap Buffer Manager (ABI-exact head of ggml_backend_cuda_buffer_context)
// ============================================================================
struct CudaBufCtxHead {
    int device;
    void* dev_ptr;
};

struct VmmRegion {
    ggml_backend_buffer_t buffer = nullptr;
    CudaBufCtxHead* ctx = nullptr;
    void* orig_dummy_ptr = nullptr;
    CUdeviceptr va = 0;
    CUmemGenericAllocationHandle handle = 0;
    size_t req_size = 0;
    size_t aligned_size = 0;
    void* host_shadow = nullptr;
    bool shadow_pinned = false;
    bool mapped = false;
};

static std::vector<VmmRegion> g_vmm_regions;
static ggml_backend_buffer_t (*g_orig_cuda_alloc)(ggml_backend_buffer_type_t, size_t) = nullptr;
static bool g_vmm_intercept_active = false;
static int g_shadow_mode = 0; // 0 = auto, 1 = pinned, 2 = pageable

static bool should_use_pinned_shadow() {
    if (g_shadow_mode == 1) return true;
    if (g_shadow_mode == 2) return false;
    MEMORYSTATUSEX ms{};
    ms.dwLength = sizeof(ms);
    if (GlobalMemoryStatusEx(&ms)) {
        const uint64_t totalGb = ms.ullTotalPhys / (1024ULL * 1024ULL * 1024ULL);
        const uint64_t availGb = ms.ullAvailPhys / (1024ULL * 1024ULL * 1024ULL);
        return (totalGb >= 24 && availGb >= 6);
    }
    return false;
}

static ggml_backend_buffer_t kupa_vmm_alloc_buffer(ggml_backend_buffer_type_t buft, size_t size) {
    if (!g_vmm_intercept_active || !g_cu.ok || size < 8ULL * 1024ULL * 1024ULL) {
        return g_orig_cuda_alloc(buft, size);
    }
    if (!g_cu.bind_ctx()) {
        return g_orig_cuda_alloc(buft, size);
    }

    const size_t gran = g_cu.granularity;
    const size_t aligned = ((size + gran - 1) / gran) * gran;

    CUdeviceptr va = 0;
    if (g_cu.cuMemAddressReserve(&va, aligned, 0, 0, 0) != 0) {
        return g_orig_cuda_alloc(buft, size);
    }

    CUmemAllocationProp prop{};
    prop.type = 1;
    prop.location.type = 1;
    prop.location.id = g_cu.dev;

    CUmemGenericAllocationHandle handle = 0;
    if (g_cu.cuMemCreate(&handle, aligned, &prop, 0) != 0) {
        g_cu.cuMemAddressFree(va, aligned);
        return g_orig_cuda_alloc(buft, size);
    }
    if (g_cu.cuMemMap(va, aligned, 0, handle, 0) != 0) {
        g_cu.cuMemRelease(handle);
        g_cu.cuMemAddressFree(va, aligned);
        return g_orig_cuda_alloc(buft, size);
    }
    CUmemAccessDesc desc{};
    desc.location = prop.location;
    desc.flags = 3;
    if (g_cu.cuMemSetAccess(va, aligned, &desc, 1) != 0) {
        g_cu.cuMemUnmap(va, aligned);
        g_cu.cuMemRelease(handle);
        g_cu.cuMemAddressFree(va, aligned);
        return g_orig_cuda_alloc(buft, size);
    }

    // Genuine ggml CUDA buffer shell preserves ggml_backend_buffer_is_cuda() == true
    ggml_backend_buffer_t buf = g_orig_cuda_alloc(buft, 16);
    if (!buf || !buf->context) {
        g_cu.cuMemUnmap(va, aligned);
        g_cu.cuMemRelease(handle);
        g_cu.cuMemAddressFree(va, aligned);
        return nullptr;
    }

    auto* ctx = reinterpret_cast<CudaBufCtxHead*>(buf->context);
    VmmRegion reg{};
    reg.buffer = buf;
    reg.ctx = ctx;
    reg.orig_dummy_ptr = ctx->dev_ptr;
    reg.va = va;
    reg.handle = handle;
    reg.req_size = size;
    reg.aligned_size = aligned;
    reg.mapped = true;

    ctx->dev_ptr = reinterpret_cast<void*>(va);
    buf->size = size;
    g_vmm_regions.push_back(reg);
    return buf;
}

static bool vmm_snapshot_weights_once() {
    if (!g_cu.ok || g_vmm_regions.empty()) return false;
    if (!g_cu.bind_ctx()) return false;
    g_cu.cuCtxSynchronize();
    const bool wantPinned = should_use_pinned_shadow();
    for (auto& reg : g_vmm_regions) {
        if (reg.host_shadow) continue;
        void* shadow = nullptr;
        bool pinned = false;
        if (wantPinned && g_cu.cuMemHostAlloc) {
            if (g_cu.cuMemHostAlloc(&shadow, reg.req_size, 0) == 0 && shadow) {
                pinned = true;
            }
        }
        if (!shadow) {
            shadow = VirtualAlloc(nullptr, reg.req_size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        }
        if (!shadow) return false;
        if (g_cu.cuMemcpyDtoH(shadow, reg.va, reg.req_size) != 0) {
            if (pinned) g_cu.cuMemFreeHost(shadow);
            else VirtualFree(shadow, 0, MEM_RELEASE);
            return false;
        }
        reg.host_shadow = shadow;
        reg.shadow_pinned = pinned;
    }
    return true;
}

static bool vmm_unmap_all() {
    if (!g_cu.ok || g_vmm_regions.empty()) return false;
    if (!g_cu.bind_ctx()) return false;
    g_cu.cuCtxSynchronize();
    for (auto& reg : g_vmm_regions) {
        if (!reg.mapped) continue;
        g_cu.cuMemUnmap(reg.va, reg.aligned_size);
        g_cu.cuMemRelease(reg.handle);
        reg.handle = 0;
        reg.mapped = false;
    }
    return true;
}

static bool vmm_remap_and_restore_all() {
    if (!g_cu.ok || g_vmm_regions.empty()) return false;
    if (!g_cu.bind_ctx()) return false;
    CUmemAllocationProp prop{};
    prop.type = 1;
    prop.location.type = 1;
    prop.location.id = g_cu.dev;
    CUmemAccessDesc desc{};
    desc.location = prop.location;
    desc.flags = 3;

    for (auto& reg : g_vmm_regions) {
        if (reg.mapped) continue;
        if (!reg.host_shadow) return false;
        CUmemGenericAllocationHandle h = 0;
        if (g_cu.cuMemCreate(&h, reg.aligned_size, &prop, 0) != 0) return false;
        if (g_cu.cuMemMap(reg.va, reg.aligned_size, 0, h, 0) != 0) {
            g_cu.cuMemRelease(h);
            return false;
        }
        if (g_cu.cuMemSetAccess(reg.va, reg.aligned_size, &desc, 1) != 0) {
            g_cu.cuMemUnmap(reg.va, reg.aligned_size);
            g_cu.cuMemRelease(h);
            return false;
        }
        if (g_cu.cuMemcpyHtoD(reg.va, reg.host_shadow, reg.req_size) != 0) {
            g_cu.cuMemUnmap(reg.va, reg.aligned_size);
            g_cu.cuMemRelease(h);
            return false;
        }
        reg.handle = h;
        reg.mapped = true;
    }
    g_cu.cuCtxSynchronize();
    return true;
}

static void vmm_cleanup_before_model_free() {
    if (!g_cu.ok) return;
    g_cu.bind_ctx();
    for (auto& reg : g_vmm_regions) {
        if (reg.ctx) {
            reg.ctx->dev_ptr = reg.orig_dummy_ptr;
        }
        if (reg.mapped) {
            g_cu.cuMemUnmap(reg.va, reg.aligned_size);
            g_cu.cuMemRelease(reg.handle);
            reg.handle = 0;
            reg.mapped = false;
        }
        if (reg.va) {
            g_cu.cuMemAddressFree(reg.va, reg.aligned_size);
            reg.va = 0;
        }
        if (reg.host_shadow) {
            if (reg.shadow_pinned) g_cu.cuMemFreeHost(reg.host_shadow);
            else VirtualFree(reg.host_shadow, 0, MEM_RELEASE);
            reg.host_shadow = nullptr;
        }
    }
    g_vmm_regions.clear();
}

// ============================================================================
// 4. Engine State & Lock-Step Multi-Sequence Batched Inference
// ============================================================================
static std::mutex g_engine_mu;
static struct llama_model* g_model = nullptr;
static const struct llama_vocab* g_vocab = nullptr;
static struct llama_context* g_ctx = nullptr;
static struct llama_context_params g_cparams{};
static std::string g_chat_tmpl;
static std::atomic<bool> g_sleeping{false};
static std::atomic<bool> g_running{true};
static std::atomic<int64_t> g_last_used_ms{0};
static SOCKET g_listen_sock = INVALID_SOCKET;
static int g_sleep_idle_sec = 60;
static int g_exit_idle_sec = 3600;
static int g_n_seq_max = 4;
static bool g_vmm_enabled = false;
static bool g_vmm_pinned_active = false;
static double g_last_wake_ms = 0.0;
static double g_last_sleep_ms = 0.0;

static int64_t now_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

static double ms_since(std::chrono::steady_clock::time_point t0) {
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
}

static void request_shutdown() {
    g_running.store(false);
    SOCKET s = g_listen_sock;
    if (s != INVALID_SOCKET) {
        g_listen_sock = INVALID_SOCKET;
        closesocket(s);
    }
}

static BOOL WINAPI console_ctrl_handler(DWORD) {
    request_shutdown();
    return TRUE;
}

static bool create_context_locked() {
    if (g_ctx) return true;
    g_ctx = g_api.llama_init_from_model(g_model, g_cparams);
    return g_ctx != nullptr;
}

static double sleep_locked() {
    if (g_sleeping.load()) return 0.0;
    auto t0 = std::chrono::steady_clock::now();
    if (g_ctx) {
        g_api.llama_free(g_ctx);
        g_ctx = nullptr;
    }
    if (g_vmm_enabled) {
        vmm_unmap_all();
    }
    g_sleeping.store(true);
    g_last_sleep_ms = ms_since(t0);
    return g_last_sleep_ms;
}

static double wake_locked() {
    if (!g_sleeping.load() && g_ctx) {
        g_last_used_ms.store(now_ms());
        return 0.0;
    }
    auto t0 = std::chrono::steady_clock::now();
    if (g_vmm_enabled) {
        if (!vmm_remap_and_restore_all()) {
            fprintf(stderr, "[kupa-mt] CRITICAL: VMM restore failed\n");
            return -1.0;
        }
    }
    if (!create_context_locked()) {
        fprintf(stderr, "[kupa-mt] CRITICAL: llama_init_from_model failed on wake\n");
        return -1.0;
    }
    g_sleeping.store(false);
    g_last_used_ms.store(now_ms());
    g_last_wake_ms = ms_since(t0);
    return g_last_wake_ms;
}

struct FormattedPrompt {
    std::string text;
    bool add_bos = true;
};

static FormattedPrompt format_user_prompt(const std::string& user_content) {
    // 1. Exact Hy-MT3 / Hy-MT2 Hunyuan chat template:
    //    <｜hy_begin▁of▁sentence｜><｜hy_User｜>{{ user_content }}<｜hy_Assistant｜>
    static const char* kHyBos = "<\xef\xbd\x9chy_begin\xe2\x96\x81of\xe2\x96\x81sentence\xef\xbd\x9c>";
    static const char* kHyUsr = "<\xef\xbd\x9chy_User\xef\xbd\x9c>";
    static const char* kHyAst = "<\xef\xbd\x9chy_Assistant\xef\xbd\x9c>";
    if (g_chat_tmpl.find("hy_User") != std::string::npos && g_chat_tmpl.find("hy_Assistant") != std::string::npos) {
        return {std::string(kHyBos) + kHyUsr + user_content + kHyAst, false};
    }
    // 2. Older Hunyuan <|startoftext|><|extra_0|>...<|extra_4|>
    if (g_chat_tmpl.find("<|extra_0|>") != std::string::npos) {
        return {"<|startoftext|><|extra_0|>" + user_content + "<|extra_4|>", false};
    }
    // 3. ChatML (<|im_start|>)
    if (g_chat_tmpl.find("<|im_start|>") != std::string::npos) {
        return {"<|im_start|>user\n" + user_content + "<|im_end|>\n<|im_start|>assistant\n", false};
    }
    // 4. Built-in llama_chat_apply_template matcher
    if (g_api.llama_chat_apply_template && !g_chat_tmpl.empty()) {
        llama_chat_message msg{"user", user_content.c_str()};
        int32_t need = g_api.llama_chat_apply_template(g_chat_tmpl.c_str(), &msg, 1, true, nullptr, 0);
        if (need > 0 && need < 1024 * 1024) {
            std::string out(static_cast<size_t>(need), '\0');
            int32_t written = g_api.llama_chat_apply_template(g_chat_tmpl.c_str(), &msg, 1, true, out.data(), need);
            if (written > 0) {
                out.resize(static_cast<size_t>(written));
                return {std::move(out), true};
            }
        }
    }
    return {user_content, true};
}

static std::vector<llama_token> tokenize_prompt(const FormattedPrompt& fp) {
    const int32_t max_toks = static_cast<int32_t>(fp.text.size()) + 32;
    std::vector<llama_token> toks(static_cast<size_t>(max_toks));
    int32_t n = g_api.llama_tokenize(g_vocab, fp.text.c_str(), static_cast<int32_t>(fp.text.size()), toks.data(), max_toks, fp.add_bos, true);
    if (n < 0) {
        toks.resize(static_cast<size_t>(-n));
        n = g_api.llama_tokenize(g_vocab, fp.text.c_str(), static_cast<int32_t>(fp.text.size()), toks.data(), -n, fp.add_bos, true);
    }
    if (n < 0) return {};
    toks.resize(static_cast<size_t>(n));
    return toks;
}

static std::string token_to_str(llama_token tok) {
    char buf[256];
    int32_t n = g_api.llama_token_to_piece(g_vocab, tok, buf, sizeof(buf), 0, false);
    if (n < 0) {
        std::string big(static_cast<size_t>(-n), '\0');
        n = g_api.llama_token_to_piece(g_vocab, tok, big.data(), -n, 0, false);
        if (n > 0) big.resize(static_cast<size_t>(n));
        else big.clear();
        return big;
    }
    return std::string(buf, static_cast<size_t>(n));
}

struct BatchResult {
    std::vector<std::string> outputs;
    double wake_ms = 0.0;
    double infer_ms = 0.0;
    int total_gen_tokens = 0;
    std::string error;
};

static BatchResult run_batch_locked(const std::vector<std::string>& prompts, int max_tokens, float temperature, float top_p, int top_k, float repeat_penalty) {
    BatchResult res;
    res.outputs.resize(prompts.size());
    if (prompts.empty()) return res;

    res.wake_ms = wake_locked();
    if (res.wake_ms < 0.0 || !g_ctx) {
        res.error = "engine_wake_failed";
        return res;
    }

    auto tInfer0 = std::chrono::steady_clock::now();
    const int chunkSize = std::max(1, g_n_seq_max);
    const int n_ctx_total = static_cast<int>(g_cparams.n_ctx);
    const int n_ctx_per_seq = n_ctx_total / chunkSize;

    for (size_t offset = 0; offset < prompts.size(); offset += static_cast<size_t>(chunkSize)) {
        const size_t count = std::min(static_cast<size_t>(chunkSize), prompts.size() - offset);
        g_api.llama_memory_clear(g_api.llama_get_memory(g_ctx), false);

        struct SeqState {
            std::vector<llama_token> prompt_toks;
            int32_t pos = 0;
            int32_t batch_idx = -1;
            int32_t gen_count = 0;
            bool done = false;
            struct llama_sampler* sampler = nullptr;
            std::string out;
        };

        std::vector<SeqState> seqs(count);
        int32_t total_prompt_toks = 0;
        for (size_t i = 0; i < count; ++i) {
            auto formatted = format_user_prompt(prompts[offset + i]);
            seqs[i].prompt_toks = tokenize_prompt(formatted);
            if (static_cast<int>(seqs[i].prompt_toks.size()) > n_ctx_per_seq - 32) {
                seqs[i].prompt_toks.resize(static_cast<size_t>(std::max(16, n_ctx_per_seq - 32)));
            }
            total_prompt_toks += static_cast<int32_t>(seqs[i].prompt_toks.size());

            auto sparams = g_api.llama_sampler_chain_default_params();
            auto* smpl = g_api.llama_sampler_chain_init(sparams);
            if (repeat_penalty > 1.0f && g_api.llama_sampler_init_penalties) {
                g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_penalties(64, repeat_penalty, 0.0f, 0.0f));
            }
            if (temperature <= 0.01f) {
                g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_greedy());
            } else {
                if (top_k > 0) g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_top_k(top_k));
                if (top_p > 0.0f && top_p < 1.0f) g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_top_p(top_p, 1));
                g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_temp(temperature));
                g_api.llama_sampler_chain_add(smpl, g_api.llama_sampler_init_dist(0x1337u + static_cast<uint32_t>(i)));
            }
            seqs[i].sampler = smpl;
            if (seqs[i].prompt_toks.empty()) seqs[i].done = true;
        }

        const int32_t max_b = static_cast<int32_t>(g_cparams.n_batch);
        llama_batch batch = g_api.llama_batch_init(std::max(max_b, static_cast<int32_t>(count)), 0, 1);

        if (total_prompt_toks <= max_b) {
            batch.n_tokens = 0;
            for (size_t i = 0; i < count; ++i) {
                auto& s = seqs[i];
                for (size_t j = 0; j < s.prompt_toks.size(); ++j) {
                    const int32_t idx = batch.n_tokens++;
                    batch.token[idx] = s.prompt_toks[j];
                    batch.pos[idx] = static_cast<llama_pos>(j);
                    batch.n_seq_id[idx] = 1;
                    batch.seq_id[idx][0] = static_cast<llama_seq_id>(i);
                    batch.logits[idx] = (j + 1 == s.prompt_toks.size()) ? 1 : 0;
                    if (j + 1 == s.prompt_toks.size()) s.batch_idx = idx;
                }
                s.pos = static_cast<int32_t>(s.prompt_toks.size());
            }
            if (batch.n_tokens > 0 && g_api.llama_decode(g_ctx, batch) != 0) {
                res.error = "prefill_decode_failed";
            }
        } else {
            for (size_t i = 0; i < count && res.error.empty(); ++i) {
                auto& s = seqs[i];
                size_t p = 0;
                while (p < s.prompt_toks.size()) {
                    const size_t take = std::min(static_cast<size_t>(max_b), s.prompt_toks.size() - p);
                    batch.n_tokens = 0;
                    for (size_t j = 0; j < take; ++j) {
                        const int32_t idx = batch.n_tokens++;
                        batch.token[idx] = s.prompt_toks[p + j];
                        batch.pos[idx] = static_cast<llama_pos>(p + j);
                        batch.n_seq_id[idx] = 1;
                        batch.seq_id[idx][0] = static_cast<llama_seq_id>(i);
                        const bool isLast = (p + j + 1 == s.prompt_toks.size());
                        batch.logits[idx] = isLast ? 1 : 0;
                        if (isLast) s.batch_idx = idx;
                    }
                    if (g_api.llama_decode(g_ctx, batch) != 0) {
                        res.error = "prefill_chunk_failed";
                        break;
                    }
                    p += take;
                }
                s.pos = static_cast<int32_t>(s.prompt_toks.size());
            }
        }

        if (res.error.empty()) {
            const int cap = std::max(1, std::min(max_tokens, n_ctx_per_seq - 16));
            for (int step = 0; step < cap; ++step) {
                batch.n_tokens = 0;
                int active = 0;
                for (size_t i = 0; i < count; ++i) {
                    auto& s = seqs[i];
                    if (s.done) continue;
                    llama_token tok = g_api.llama_sampler_sample(s.sampler, g_ctx, s.batch_idx);
                    if (g_api.llama_vocab_is_eog(g_vocab, tok) || s.pos >= n_ctx_per_seq - 2) {
                        s.done = true;
                        continue;
                    }
                    s.out += token_to_str(tok);
                    s.gen_count++;
                    res.total_gen_tokens++;
                    if (s.gen_count >= cap) {
                        s.done = true;
                        continue;
                    }
                    const int32_t idx = batch.n_tokens++;
                    batch.token[idx] = tok;
                    batch.pos[idx] = s.pos++;
                    batch.n_seq_id[idx] = 1;
                    batch.seq_id[idx][0] = static_cast<llama_seq_id>(i);
                    batch.logits[idx] = 1;
                    s.batch_idx = idx;
                    active++;
                }
                if (active == 0) break;
                if (g_api.llama_decode(g_ctx, batch) != 0) {
                    res.error = "decode_step_failed";
                    break;
                }
            }
        }

        g_api.llama_batch_free(batch);
        for (size_t i = 0; i < count; ++i) {
            if (seqs[i].sampler) g_api.llama_sampler_free(seqs[i].sampler);
            res.outputs[offset + i] = std::move(seqs[i].out);
        }
        if (!res.error.empty()) break;
    }

    g_last_used_ms.store(now_ms());
    res.infer_ms = ms_since(tInfer0);
    return res;
}

// ============================================================================
// 5. Minimal Safe JSON Parser & Serializer
// ============================================================================
static std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 16);
    for (unsigned char c : s) {
        switch (c) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    snprintf(buf, sizeof(buf), "\\u%04x", c);
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(c));
                }
        }
    }
    return out;
}

static void append_utf8(std::string& out, uint32_t cp) {
    if (cp <= 0x7F) {
        out.push_back(static_cast<char>(cp));
    } else if (cp <= 0x7FF) {
        out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0xFFFF) {
        out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp <= 0x10FFFF) {
        out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
}

static bool parse_json_string(const std::string& src, size_t& pos, std::string& out) {
    if (pos >= src.size() || src[pos] != '"') return false;
    pos++;
    out.clear();
    while (pos < src.size()) {
        char c = src[pos++];
        if (c == '"') return true;
        if (c == '\\') {
            if (pos >= src.size()) return false;
            char e = src[pos++];
            switch (e) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    if (pos + 4 > src.size()) return false;
                    uint32_t cp = static_cast<uint32_t>(strtoul(src.substr(pos, 4).c_str(), nullptr, 16));
                    pos += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF && pos + 6 <= src.size() && src[pos] == '\\' && src[pos + 1] == 'u') {
                        uint32_t lo = static_cast<uint32_t>(strtoul(src.substr(pos + 2, 4).c_str(), nullptr, 16));
                        if (lo >= 0xDC00 && lo <= 0xDFFF) {
                            pos += 6;
                            cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
                        }
                    }
                    append_utf8(out, cp);
                    break;
                }
                default: out.push_back(e); break;
            }
        } else {
            out.push_back(c);
        }
    }
    return false;
}

static void skip_ws(const std::string& s, size_t& pos) {
    while (pos < s.size() && (s[pos] == ' ' || s[pos] == '\t' || s[pos] == '\r' || s[pos] == '\n')) pos++;
}

static bool extract_json_number(const std::string& body, const std::string& key, double& out) {
    const std::string needle = "\"" + key + "\"";
    size_t p = body.find(needle);
    if (p == std::string::npos) return false;
    p += needle.size();
    skip_ws(body, p);
    if (p >= body.size() || body[p] != ':') return false;
    p++;
    skip_ws(body, p);
    char* end = nullptr;
    double v = strtod(body.c_str() + p, &end);
    if (end == body.c_str() + p) return false;
    out = v;
    return true;
}

static std::vector<std::string> extract_prompts_from_json(const std::string& body, bool isBatch) {
    std::vector<std::string> prompts;
    if (isBatch) {
        size_t p = body.find("\"prompts\"");
        if (p == std::string::npos) return prompts;
        p = body.find('[', p);
        if (p == std::string::npos) return prompts;
        p++;
        while (p < body.size()) {
            skip_ws(body, p);
            if (p >= body.size() || body[p] == ']') break;
            if (body[p] == ',') { p++; continue; }
            std::string item;
            if (!parse_json_string(body, p, item)) break;
            prompts.push_back(std::move(item));
        }
        return prompts;
    }
    size_t p = body.find("\"content\"");
    std::string lastContent;
    while (p != std::string::npos) {
        size_t q = p + 9;
        skip_ws(body, q);
        if (q < body.size() && body[q] == ':') {
            q++;
            skip_ws(body, q);
            std::string s;
            if (parse_json_string(body, q, s)) {
                lastContent = std::move(s);
            }
        }
        p = body.find("\"content\"", p + 9);
    }
    if (!lastContent.empty()) prompts.push_back(std::move(lastContent));
    return prompts;
}

// ============================================================================
// 6. Loopback-Only HTTP/1.1 Server (Winsock2)
// ============================================================================
static void send_http(SOCKET client, int status, const char* statusText, const std::string& body) {
    std::ostringstream oss;
    oss << "HTTP/1.1 " << status << " " << statusText << "\r\n"
        << "Content-Type: application/json; charset=utf-8\r\n"
        << "Content-Length: " << body.size() << "\r\n"
        << "Connection: close\r\n\r\n"
        << body;
    std::string resp = oss.str();
    size_t sent = 0;
    while (sent < resp.size()) {
        int n = send(client, resp.data() + sent, static_cast<int>(resp.size() - sent), 0);
        if (n <= 0) break;
        sent += static_cast<size_t>(n);
    }
}

static void handle_client(SOCKET client) {
    DWORD timeoutMs = 20000;
    setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));
    setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&timeoutMs), sizeof(timeoutMs));

    std::string req;
    req.reserve(4096);
    char buf[4096];
    size_t headerEnd = std::string::npos;
    size_t contentLen = 0;

    while (req.size() < 2 * 1024 * 1024) {
        int n = recv(client, buf, sizeof(buf), 0);
        if (n <= 0) break;
        req.append(buf, static_cast<size_t>(n));
        if (headerEnd == std::string::npos) {
            headerEnd = req.find("\r\n\r\n");
            if (headerEnd != std::string::npos) {
                std::string lower = req.substr(0, headerEnd);
                std::transform(lower.begin(), lower.end(), lower.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
                size_t cl = lower.find("content-length:");
                if (cl != std::string::npos) {
                    contentLen = static_cast<size_t>(strtoull(lower.c_str() + cl + 15, nullptr, 10));
                    if (contentLen > 2 * 1024 * 1024) {
                        send_http(client, 413, "Payload Too Large", "{\"error\":\"payload_too_large\"}");
                        closesocket(client);
                        return;
                    }
                }
            }
        }
        if (headerEnd != std::string::npos && req.size() >= headerEnd + 4 + contentLen) {
            break;
        }
    }

    if (headerEnd == std::string::npos) {
        closesocket(client);
        return;
    }

    size_t sp1 = req.find(' ');
    size_t sp2 = sp1 != std::string::npos ? req.find(' ', sp1 + 1) : std::string::npos;
    if (sp1 == std::string::npos || sp2 == std::string::npos) {
        send_http(client, 400, "Bad Request", "{\"error\":\"bad_request\"}");
        closesocket(client);
        return;
    }

    std::string method = req.substr(0, sp1);
    std::string path = req.substr(sp1 + 1, sp2 - sp1 - 1);
    std::string body = req.substr(headerEnd + 4, std::min(contentLen, req.size() - (headerEnd + 4)));

    if (method == "GET" && path == "/health") {
        double vramFreeMb = 0.0, vramTotalMb = 0.0;
        if (g_cu.ok && g_cu.cuMemGetInfo && g_cu.bind_ctx()) {
            size_t f = 0, t = 0;
            if (g_cu.cuMemGetInfo(&f, &t) == 0) {
                vramFreeMb = f / (1024.0 * 1024.0);
                vramTotalMb = t / (1024.0 * 1024.0);
            }
        }
        char json[512];
        snprintf(json, sizeof(json),
            "{\"status\":\"ok\",\"engine\":\"%s\",\"sleeping\":%s,\"vmm\":%s,\"pinned\":%s,\"batch\":true,\"last_wake_ms\":%.2f,\"last_sleep_ms\":%.2f,\"vram_free_mb\":%.1f,\"vram_total_mb\":%.1f}",
            g_vmm_enabled ? "kupa-mt-cuda-vmm" : "kupa-mt-llama",
            g_sleeping.load() ? "true" : "false",
            g_vmm_enabled ? "true" : "false",
            g_vmm_pinned_active ? "true" : "false",
            g_last_wake_ms, g_last_sleep_ms, vramFreeMb, vramTotalMb);
        send_http(client, 200, "OK", json);
        closesocket(client);
        return;
    }

    if (method == "POST" && path == "/sleep") {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        double ms = sleep_locked();
        char json[256];
        snprintf(json, sizeof(json), "{\"ok\":true,\"sleeping\":true,\"sleep_ms\":%.2f}", ms);
        send_http(client, 200, "OK", json);
        closesocket(client);
        return;
    }

    if (method == "POST" && path == "/wake") {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        double ms = wake_locked();
        if (ms < 0.0) {
            send_http(client, 500, "Internal Server Error", "{\"ok\":false,\"error\":\"wake_failed\"}");
        } else {
            char json[256];
            snprintf(json, sizeof(json), "{\"ok\":true,\"sleeping\":false,\"wake_ms\":%.2f}", ms);
            send_http(client, 200, "OK", json);
        }
        closesocket(client);
        return;
    }

    if (method == "POST" && (path == "/v1/chat/completions" || path == "/v1/translate-batch")) {
        const bool isBatch = (path == "/v1/translate-batch");
        auto prompts = extract_prompts_from_json(body, isBatch);
        if (prompts.empty()) {
            send_http(client, 400, "Bad Request", "{\"error\":\"empty_prompts\"}");
            closesocket(client);
            return;
        }
        double maxTokD = 512, tempD = 0.25, topPD = 0.6, topKD = 20, repD = 1.05;
        extract_json_number(body, "max_tokens", maxTokD);
        extract_json_number(body, "temperature", tempD);
        extract_json_number(body, "top_p", topPD);
        extract_json_number(body, "top_k", topKD);
        extract_json_number(body, "repeat_penalty", repD);

        BatchResult br;
        {
            std::lock_guard<std::mutex> lk(g_engine_mu);
            br = run_batch_locked(prompts, static_cast<int>(maxTokD), static_cast<float>(tempD), static_cast<float>(topPD), static_cast<int>(topKD), static_cast<float>(repD));
        }

        if (!br.error.empty()) {
            send_http(client, 500, "Internal Server Error", "{\"error\":\"" + json_escape(br.error) + "\"}");
            closesocket(client);
            return;
        }

        const double tps = br.infer_ms > 0.1 ? (br.total_gen_tokens * 1000.0 / br.infer_ms) : 0.0;
        if (isBatch) {
            std::ostringstream oss;
            oss << "{\"translations\":[";
            for (size_t i = 0; i < br.outputs.size(); ++i) {
                if (i > 0) oss << ",";
                oss << "\"" << json_escape(br.outputs[i]) << "\"";
            }
            oss << "],\"timings\":{\"wake_ms\":" << br.wake_ms
                << ",\"infer_ms\":" << br.infer_ms
                << ",\"gen_tokens\":" << br.total_gen_tokens
                << ",\"tok_per_sec\":" << tps << "}}";
            send_http(client, 200, "OK", oss.str());
        } else {
            std::ostringstream oss;
            oss << "{\"choices\":[{\"index\":0,\"message\":{\"role\":\"assistant\",\"content\":\""
                << json_escape(br.outputs[0])
                << "\"},\"finish_reason\":\"stop\"}],\"timings\":{\"wake_ms\":" << br.wake_ms
                << ",\"predicted_ms\":" << br.infer_ms
                << ",\"predicted_n\":" << br.total_gen_tokens
                << ",\"predicted_per_second\":" << tps << "}}";
            send_http(client, 200, "OK", oss.str());
        }
        closesocket(client);
        return;
    }

    send_http(client, 404, "Not Found", "{\"error\":\"not_found\"}");
    closesocket(client);
}

static void silent_log_cb(enum ggml_log_level level, const char* text, void*) {
    if (level == GGML_LOG_LEVEL_ERROR) {
        fprintf(stderr, "%s", text);
    }
}

static std::wstring utf8_to_wide(const std::string& s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, nullptr, 0);
    std::wstring out(static_cast<size_t>(std::max(0, len - 1)), L'\0');
    if (len > 1) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, out.data(), len);
    return out;
}

static std::string wide_to_utf8(const std::wstring& s) {
    if (s.empty()) return {};
    int len = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), -1, nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(std::max(0, len - 1)), '\0');
    if (len > 1) WideCharToMultiByte(CP_UTF8, 0, s.c_str(), -1, out.data(), len, nullptr, nullptr);
    return out;
}

int main(int argc, char** argv) {
    SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
    SetConsoleCtrlHandler(console_ctrl_handler, TRUE);

    std::string modelPath;
    std::string binDirUtf8;
    std::string extraDllDirUtf8;
    int port = 19600;
    int nCtx = 4096;
    int nParallel = 4;
    int nGpuLayers = 99;
    DWORD parentPid = 0;
    bool startSleeping = false;

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        auto next = [&]() -> std::string { return (i + 1 < argc) ? std::string(argv[++i]) : std::string(); };
        if (a == "--model" || a == "-m") modelPath = next();
        else if (a == "--bin-dir") binDirUtf8 = next();
        else if (a == "--cuda-dll-dir") extraDllDirUtf8 = next();
        else if (a == "--port") port = atoi(next().c_str());
        else if (a == "--ctx-size") nCtx = atoi(next().c_str());
        else if (a == "--parallel") nParallel = atoi(next().c_str());
        else if (a == "--n-gpu-layers" || a == "-ngl") nGpuLayers = atoi(next().c_str());
        else if (a == "--sleep-idle-seconds") g_sleep_idle_sec = atoi(next().c_str());
        else if (a == "--exit-idle-seconds") g_exit_idle_sec = atoi(next().c_str());
        else if (a == "--parent-pid") parentPid = static_cast<DWORD>(strtoul(next().c_str(), nullptr, 10));
        else if (a == "--start-sleeping") startSleeping = true;
        else if (a == "--shadow-mode") {
            std::string m = next();
            if (m == "pinned") g_shadow_mode = 1;
            else if (m == "pageable") g_shadow_mode = 2;
            else g_shadow_mode = 0;
        }
    }

    if (modelPath.empty()) {
        fprintf(stderr, "Usage: kupa-mt-engine --model <gguf> [--port 19600] [--bin-dir <dir>] [--cuda-dll-dir <dir>] [--sleep-idle-seconds 60] [--exit-idle-seconds 3600] [--parent-pid <pid>]\n");
        return 1;
    }

    std::wstring binDirW;
    if (!binDirUtf8.empty()) {
        binDirW = utf8_to_wide(binDirUtf8);
    } else {
        wchar_t exePath[MAX_PATH];
        GetModuleFileNameW(nullptr, exePath, MAX_PATH);
        std::wstring ep(exePath);
        size_t sl = ep.find_last_of(L"\\/");
        binDirW = (sl != std::wstring::npos) ? ep.substr(0, sl) : L".";
        binDirUtf8 = wide_to_utf8(binDirW);
    }

    auto tBoot0 = std::chrono::steady_clock::now();
    if (!g_api.load(binDirW, utf8_to_wide(extraDllDirUtf8))) {
        return 2;
    }
    if (g_api.llama_log_set) g_api.llama_log_set(silent_log_cb, nullptr);

    g_api.ggml_backend_load_all_from_path(binDirUtf8.c_str());
    g_api.llama_backend_init();
    g_api.resolve_cuda_module();

    ggml_backend_buffer_type_t cudaBuft = nullptr;
    if (nGpuLayers != 0 && g_api.ggml_backend_cuda_buffer_type && g_cu.init()) {
        cudaBuft = g_api.ggml_backend_cuda_buffer_type(0);
        if (cudaBuft && cudaBuft->iface.alloc_buffer) {
            g_orig_cuda_alloc = cudaBuft->iface.alloc_buffer;
            cudaBuft->iface.alloc_buffer = kupa_vmm_alloc_buffer;
            g_vmm_intercept_active = true;
        }
    }

    auto mparams = g_api.llama_model_default_params();
    mparams.n_gpu_layers = nGpuLayers;
    mparams.use_mmap = true;
    g_model = g_api.llama_model_load_from_file(modelPath.c_str(), mparams);

    g_vmm_intercept_active = false;
    if (cudaBuft && g_orig_cuda_alloc) {
        cudaBuft->iface.alloc_buffer = g_orig_cuda_alloc;
    }

    if (!g_model) {
        fprintf(stderr, "[kupa-mt] Failed to load model: %s\n", modelPath.c_str());
        vmm_cleanup_before_model_free();
        return 3;
    }

    g_vocab = g_api.llama_model_get_vocab(g_model);
    if (g_api.llama_model_chat_template) {
        const char* t = g_api.llama_model_chat_template(g_model, nullptr);
        if (t) g_chat_tmpl = t;
    }

    if (!g_vmm_regions.empty()) {
        auto tSnap = std::chrono::steady_clock::now();
        if (vmm_snapshot_weights_once()) {
            g_vmm_enabled = true;
            g_vmm_pinned_active = g_vmm_regions[0].shadow_pinned;
            size_t totalBytes = 0;
            for (const auto& r : g_vmm_regions) totalBytes += r.req_size;
            fprintf(stderr, "[kupa-mt] CUDA VMM hot-swap ARMED: %zu region(s), %.1f MB, snapshot=%.1fms, pinned=%d\n",
                g_vmm_regions.size(), totalBytes / (1024.0 * 1024.0), ms_since(tSnap), g_vmm_pinned_active ? 1 : 0);
        }
    }

    g_n_seq_max = std::max(1, std::min(8, nParallel));
    g_cparams = g_api.llama_context_default_params();
    g_cparams.n_ctx = static_cast<uint32_t>(std::max(1024, nCtx));
    g_cparams.n_batch = 2048;
    g_cparams.n_ubatch = 512;
    g_cparams.n_seq_max = static_cast<uint32_t>(g_n_seq_max);
    g_cparams.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_ENABLED;
    g_cparams.kv_unified = false;
    g_cparams.offload_kqv = (nGpuLayers != 0);
    g_cparams.no_perf = true;

    if (startSleeping && g_vmm_enabled) {
        vmm_unmap_all();
        g_sleeping.store(true);
    } else if (!create_context_locked()) {
        fprintf(stderr, "[kupa-mt] Failed to create llama_context\n");
        vmm_cleanup_before_model_free();
        g_api.llama_model_free(g_model);
        return 4;
    }

    g_last_used_ms.store(now_ms());
    fprintf(stderr, "[kupa-mt] READY in %.1fms on 127.0.0.1:%d (vmm=%d, pinned=%d, sleeping=%d, seq=%d)\n",
        ms_since(tBoot0), port, g_vmm_enabled ? 1 : 0, g_vmm_pinned_active ? 1 : 0, g_sleeping.load() ? 1 : 0, g_n_seq_max);
    fflush(stderr);

    WSADATA wsa{};
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return 5;
    g_listen_sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (g_listen_sock == INVALID_SOCKET) return 6;
    BOOL reuse = TRUE;
    setsockopt(g_listen_sock, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&reuse), sizeof(reuse));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<u_short>(port));
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    if (bind(g_listen_sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0 || listen(g_listen_sock, 32) != 0) {
        fprintf(stderr, "[kupa-mt] bind/listen failed on 127.0.0.1:%d\n", port);
        closesocket(g_listen_sock);
        g_listen_sock = INVALID_SOCKET;
        return 7;
    }

    HANDLE hParent = parentPid > 0 ? OpenProcess(SYNCHRONIZE, FALSE, parentPid) : nullptr;
    std::thread watchdogThread([&]() {
        while (g_running.load()) {
            Sleep(500);
            if (!g_running.load()) break;
            if (hParent && WaitForSingleObject(hParent, 0) == WAIT_OBJECT_0) {
                request_shutdown();
                break;
            }
            const int64_t idleMs = now_ms() - g_last_used_ms.load();
            if (g_exit_idle_sec > 0 && idleMs >= static_cast<int64_t>(g_exit_idle_sec) * 1000) {
                request_shutdown();
                break;
            }
            if (g_sleep_idle_sec > 0 && g_vmm_enabled && !g_sleeping.load() &&
                idleMs >= static_cast<int64_t>(g_sleep_idle_sec) * 1000) {
                std::lock_guard<std::mutex> lk(g_engine_mu);
                if (!g_sleeping.load() && (now_ms() - g_last_used_ms.load()) >= static_cast<int64_t>(g_sleep_idle_sec) * 1000) {
                    sleep_locked();
                }
            }
        }
    });

    while (g_running.load()) {
        SOCKET s = g_listen_sock;
        if (s == INVALID_SOCKET) break;
        SOCKET c = accept(s, nullptr, nullptr);
        if (c == INVALID_SOCKET) {
            if (!g_running.load()) break;
            continue;
        }
        std::thread([c]() { handle_client(c); }).detach();
    }

    request_shutdown();
    if (watchdogThread.joinable()) watchdogThread.join();
    if (hParent) CloseHandle(hParent);

    {
        std::lock_guard<std::mutex> lk(g_engine_mu);
        if (g_ctx) { g_api.llama_free(g_ctx); g_ctx = nullptr; }
        vmm_cleanup_before_model_free();
        if (g_model) { g_api.llama_model_free(g_model); g_model = nullptr; }
    }
    g_api.llama_backend_free();
    WSACleanup();
    return 0;
}
