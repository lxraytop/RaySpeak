// veRTC（火山引擎 RTC）本地采集薄封装。
//
// 只负责：创建引擎 → 打开内部采集 → 把 onRecordAudioFrame 的 i16 PCM
// 转成 f32 并交给 Rust 回调。不进房、不推流、不鉴权（AppId 从环境变量来）。
//
// 严格约束：
//   - 回调线程只做 memcpy/换算，禁止加锁、分配与日志；
//   - is_game_scene 必须为 false，否则 startAudioCapture() 返回 -13；
//   - 只用 onRecordAudioFrame，不用 onRecordAudioFrameOriginal。

#include <cstdint>
#include <cstdio>
#include <cstring>

#include "bytertc_engine.h"
#include "rtc/bytertc_audio_frame.h"

using namespace bytertc;

typedef void (*rs_frame_fn)(const float* samples, int count, int sample_rate, int channels,
                            int64_t ts_us, void* user);

class RsObserver;
class RsHandler;

struct RsVolc {
    IRTCEngine* engine = nullptr;
    RsObserver* observer = nullptr;
    RsHandler* handler = nullptr;
    rs_frame_fn callback = nullptr;
    void* user = nullptr;
    int capturing = 0;
};

class RsHandler : public IRTCEngineEventHandler {
public:
    void onWarning(int) override {}
    void onError(int) override {}
};

class RsObserver : public IAudioFrameObserver {
public:
    explicit RsObserver(RsVolc* owner) : owner_(owner) {}

    void onRecordAudioFrameOriginal(const IAudioFrame&) override {}

    void onRecordAudioFrame(const IAudioFrame& frame) override {
        RsVolc* owner = owner_;
        if (owner == nullptr || owner->callback == nullptr) return;
        const int bytes = frame.dataSize();
        if (bytes <= 0) return;
        const int channels = (frame.channel() == kAudioChannelStereo) ? 2 : 1;
        int count = bytes / 2;
        // 20ms@48k 单声道是 960 点，双声道 1920 点；留足余量但绝不能分配。
        const int limit = 8192;
        if (count > limit) count = limit;
        float scratch[limit];
        const int16_t* pcm = reinterpret_cast<const int16_t*>(frame.data());
        for (int i = 0; i < count; ++i) {
            scratch[i] = pcm[i] * (1.0f / 32768.0f);
        }
        owner->callback(scratch, count, static_cast<int>(frame.sampleRate()), channels,
                        static_cast<int64_t>(frame.timestampUs()), owner->user);
    }

    void onPlaybackAudioFrame(const IAudioFrame&) override {}
    void onRemoteUserAudioFrame(const char*, const StreamInfo&, const IAudioFrame&) override {}
    void onMixedAudioFrame(const IAudioFrame&) override {}
    void onCaptureMixedAudioFrame(const IAudioFrame&) override {}

private:
    RsVolc* owner_;
};

static int rs_register(RsVolc* h) {
    if (h == nullptr || h->engine == nullptr) return -1;
    int rc = h->engine->registerAudioFrameObserver(h->observer);
    if (rc != 0) return rc;
    AudioFormat format;
    format.sample_rate = kAudioSampleRate48000;
    format.channel = kAudioChannelMono;
    return h->engine->enableAudioFrameCallback(AudioFrameCallbackMethod::kRecord, format);
}

extern "C" {

void* rs_volc_init(const char* app_id) {
    if (app_id == nullptr || app_id[0] == '\0') return nullptr;
    EngineConfig config;
    config.app_id = app_id;
    // true 会让 startAudioCapture() 直接返回 -13。
    config.is_game_scene = false;
    RsHandler* handler = new RsHandler();
    IRTCEngine* engine = IRTCEngine::createRTCEngine(config, handler);
    if (engine == nullptr) {
        delete handler;
        return nullptr;
    }
    RsVolc* h = new RsVolc();
    h->engine = engine;
    h->handler = handler;
    h->observer = new RsObserver(h);
    if (rs_register(h) < 0) {
        engine->registerAudioFrameObserver(nullptr);
        IRTCEngine::destroyRTCEngine();
        delete h->observer;
        delete h;
        delete handler;
        return nullptr;
    }
    return h;
}

// 先设置回调再 start；回调在 SDK 采集线程内触发。
void rs_volc_set_callback(void* handle, rs_frame_fn cb, void* user) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr) return;
    h->callback = cb;
    h->user = user;
}

int rs_volc_start(void* handle, int ans_mode) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr) return -1;
    h->engine->setAudioProfile(kAudioProfileTypeHD);
    h->engine->setAnsMode(static_cast<AnsMode>(ans_mode));
    int rc = h->engine->startAudioCapture();
    if (rc == 0) h->capturing = 1;
    return rc;
}

int rs_volc_stop(void* handle) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr) return -1;
    int rc = h->engine->stopAudioCapture();
    h->capturing = 0;
    return rc;
}

int rs_volc_set_ans(void* handle, int mode) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr) return -1;
    return h->engine->setAnsMode(static_cast<AnsMode>(mode));
}

// 每行 "device_id\tdevice_name\tsystem_default\n"；返回写入字节数，负数为错误。
int rs_volc_list_devices(void* handle, char* out, int capacity) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr || out == nullptr || capacity <= 0) return -1;
    IAudioDeviceManager* manager = h->engine->getAudioDeviceManager();
    if (manager == nullptr) return -2;
    IAudioDeviceCollection* collection = manager->enumerateAudioCaptureDevices();
    if (collection == nullptr) return -3;
    int used = 0;
    const int count = collection->getCount();
    for (int i = 0; i < count; ++i) {
        AudioDeviceInfo info;
        if (collection->getDevice(i, &info) != 0) continue;
        const char* flag = info.is_system_default ? "1" : "0";
        int written = snprintf(out + used, static_cast<size_t>(capacity - used), "%s\t%s\t%s\n",
                               info.device_id, info.device_name, flag);
        if (written <= 0) break;
        if (used + written >= capacity) break;
        used += written;
    }
    collection->release();
    return used;
}

int rs_volc_set_device(void* handle, const char* device_id) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr) return -1;
    IAudioDeviceManager* manager = h->engine->getAudioDeviceManager();
    if (manager == nullptr) return -2;
    if (device_id == nullptr || device_id[0] == '\0') {
        manager->followSystemCaptureDevice(true);
        return 0;
    }
    manager->followSystemCaptureDevice(false);
    return manager->setAudioCaptureDevice(device_id);
}

// percent: 0..400，100 为原始音量。
int rs_volc_set_gain(void* handle, int percent) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr || h->engine == nullptr) return -1;
    if (percent < 0) percent = 0;
    if (percent > 400) percent = 400;
    return h->engine->setCaptureVolume(percent);
}

void rs_volc_destroy(void* handle) {
    RsVolc* h = static_cast<RsVolc*>(handle);
    if (h == nullptr) return;
    h->callback = nullptr;
    h->user = nullptr;
    if (h->engine != nullptr) {
        h->engine->stopAudioCapture();
        h->engine->registerAudioFrameObserver(nullptr);
        IRTCEngine::destroyRTCEngine();
    }
    delete h->observer;
    delete h->handler;
    delete h;
}

}  // extern "C"
