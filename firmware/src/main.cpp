// StackChan Agent Monitor 固件
// 行协议见 docs/DESIGN.md 第 4、6 节与 bridge/README.md。串口上每行一个 JSON。
#include <Arduino.h>
#include <functional>
#include <ArduinoJson.h>
#include <M5StackChan.h>
#include <ESPmDNS.h>
#include <Preferences.h>
#include <WiFi.h>
#include <mbedtls/base64.h>
#include <esp_partition.h>
#include <esp_ota_ops.h>
#include <SHA2Builder.h>
#include <esp_wn_iface.h>
#include <esp_wn_models.h>
#include <model_path.h>
#include "icons.h"
#include "blob_shapes.h"
#include "bloub_anim.h"

#define FW_VERSION "0.5.0"

namespace {

// ---------------------------------------------------------------- 状态 ----
struct Win {
    char id[12];
    int pct;
    uint32_t reset;
};
struct Quota {
    Win win[4];
    int n = 0;
    bool stale = true, auth = false, have = false;
    int level = 0;  // 0 正常 1 >85 2 >95
};
struct Session {
    char id[40], name[44], src[8], state[10];
    bool used = false;
};
struct Ask {
    char id[40], title[44], body[200], src[8], proj[44];
    uint32_t deadline = 0;
    uint32_t ttlMs = 30000;
    bool allow = true, used = false;
};

enum View { V_FACE, V_QUOTA, V_CLAUDE, V_CODEX, V_SESSIONS, V_SETTINGS, V_COUNT };
enum VoiceState { VS_IDLE, VS_LISTEN, VS_THINK, VS_SPEAK };
enum Mood { M_IDLE, M_WORK, M_WAIT, M_SWEAT, M_DIZZY, M_SLEEP, M_HAPPY, M_LISTEN, M_THINK, M_SPEAK };

Quota quota[2];  // 0 claude 1 codex
Session sessions[8];
Ask asks[4];
int askCount = 0;

char inputId[40] = "", inputBody[200] = "";
char banner[120] = "";
uint32_t bannerUntil = 0, bannerAt = 0, happyUntil = 0;
uint8_t bannerKind = 0;  // 0 提示 1 完成 2 警告
uint32_t faceUs[6] = {};  // 脸的局部刷新各段耗时：算姿态、清空、绘制、推送（dbg info 里的 fus）
uint32_t drawUs = 0, renderUs = 0;  // 最近一次整屏绘制加推送的耗时，dbg info 里的 rus
volatile uint8_t otaState = 0;  // 无线升级：0 空闲 1 正在下载 2 成功待重启 3 失败待上报
uint32_t loopGapMax = 0;  // 主循环两圈之间的最长间隔（调试用，info 读一次清零）
bool uiDirty = true;  // 有事件（收到消息、点按、滑动）时置位，下一帧整屏重画
bloub::Engine fe;      // 脸的动画播放器
int dbgMood = -1;       // 调试命令 mood 强制表情，-1 为自动

View view = V_FACE;
uint32_t lastTouchMs = 0, lastRxMs = 0, lastHelloTx = 0;
bool everRx = false;
uint32_t epochBase = 0, epochAtMs = 0;

VoiceState voice = VS_IDLE;
char voiceText[200] = "";
int voiceTarget = 0;  // 0 claude 1 codex
bool voiceHadSpeech = false, voiceEndPending = false, voiceFollowUp = false;
int voiceLevel = 0;

struct Settings {
    uint8_t bright = 2;  // 0..3
    bool leds = true, sound = true, motion = true, dnd = false;
    uint8_t vol = 4;  // 0 静音，1..5
    uint8_t wake = 1;  // 唤醒词：0 关，1.. 对应 WAKE_WORDS
} cfg;
Preferences prefs;
const uint8_t VOL_TABLE[6] = {0, 70, 120, 170, 215, 255};
int gVol = 215;  // 扬声器音量（0..255），由设置页的音量档位决定；调试命令 vol 可临时改
void applyVol()
{
    cfg.vol = min<uint8_t>(cfg.vol, 5);
    cfg.sound = cfg.vol > 0;
    gVol = VOL_TABLE[cfg.vol];
    if (M5.Speaker.isEnabled()) M5.Speaker.setVolume(gVol);
}

M5Canvas cv(&M5.Display);

bool online() { return everRx && (int32_t)(millis() - lastRxMs) < 70000; }
uint32_t nowEpoch() { return epochBase ? epochBase + (millis() - epochAtMs) / 1000 : 0; }

// ---------------------------------------------------------------- 发送 ----
// ---------------------------------------------------------------- 链路 ----
// USB 串口优先；USB 上没有 bridge 时（拔了线，或电脑上 bridge 没开）才走 Wi-Fi 上的 WebSocket。
struct WifiCfg {
    char ssid[33] = "", pass[65] = "", host[64] = "", key[64] = "";
    uint16_t port = 8765;
} wcfg;
WiFiClient wsc;
bool wsUp = false, everUsb = false, lineFromUsb = true;
uint32_t lastUsbRxMs = 0, wsNextTry = 0;
// 电脑这一侧的状态（只在走 Wi-Fi 时有意义）
enum PcState : uint8_t { PC_IDLE, PC_SEARCH, PC_PAIRING, PC_REJECTED, PC_TIMEOUT, PC_LOCALONLY, PC_BUSY };
uint8_t pcState = PC_IDLE;
bool pairUp = false;       // 正连在 /pair 上等电脑确认
bool keyBad = false;       // 存着的密钥被 401 拒了
bool pairStopped = false;  // 配对被拒绝或超时后停下，等用户在屏幕上再点一次
char pairCode[5] = "";
uint32_t pairDeadline = 0, wifiLastBegin = 0;
volatile uint8_t wifiFailReason = 0;  // 最近一次掉线的原因（Wi-Fi 事件里记下）
// 扫描到的网络
struct Net {
    char ssid[33];
    int8_t rssi;
    bool lock;
};
Net nets[12];
int netCount = 0, netsLineLen = 0;
uint8_t scanState = 0;  // 0 没扫过 1 正在扫 2 有结果 3 失败
bool scanReply = false;  // 扫完要不要把结果发给电脑
uint32_t scanAt = 0;
// 屏幕上的 Wi-Fi 子页面
enum WifiPage : uint8_t { WP_NONE, WP_STATUS, WP_LIST, WP_KEYS, WP_FORGET };
uint8_t wifiPage = WP_NONE;
int dbgPc = -1, dbgWs = -1;  // 调试：强制显示某种电脑 / Wi-Fi 状态，-1 为真实状态
int proxRaw = -1;
uint32_t lastNearMs = 0;

// USB 这条线在用：70 秒内收到过电脑的消息，且没有"连续 3 秒以上检测不到 USB"。
// isPlugged() 偶尔会有一瞬间读成没插，只看瞬时值会让机器人误以为线拔了、去连一次 Wi-Fi 又马上断开。
// 时间差一律按有符号数比：别的任务（唤醒检测）也会调到这里，读到的 now 可能比另一个任务刚写下的时间早 1 毫秒，
// 无符号相减会变成四十多亿，被当成"早就超时了"。
struct UsbDiag {
    uint32_t glitches = 0, maxGoneMs = 0;  // isPlugged() 读成没插的次数、最长一次持续多久
    uint32_t jobs = 0, jobAtMs = 0;        // 插着 USB 用过之后又去连 Wi-Fi 的次数、最近一次的时刻
    int32_t jobRxAge = 0, jobGoneMs = 0;   // 那一刻：距上次 USB 收到消息多久、已经连续多久检测不到 USB（-1 为检测得到）
    bool jobPlug = false;
} usbDiag;
bool usbGoneFlag = false;
uint32_t usbGoneSince = 0;
bool usbActive()
{
    uint32_t now = millis();
    if (Serial.isPlugged()) {
        if (usbGoneFlag) {
            uint32_t dur = now - usbGoneSince;
            if ((int32_t)dur > 0 && dur > usbDiag.maxGoneMs) usbDiag.maxGoneMs = dur;
        }
        usbGoneFlag = false;
    } else if (!usbGoneFlag)
        usbGoneSince = now, usbGoneFlag = true, usbDiag.glitches++;
    bool gone = usbGoneFlag && (int32_t)(now - usbGoneSince) > 3000;
    return everUsb && !gone && (int32_t)(now - lastUsbRxMs) < 70000;
}

void wsSendFrame(uint8_t op, const char* p, size_t n)
{
    static uint8_t f[1408];
    if ((!wsUp && !pairUp) || n > sizeof(f) - 8) return;
    size_t h = 0;
    f[h++] = 0x80 | op;
    if (n < 126)
        f[h++] = 0x80 | n;
    else {
        f[h++] = 0x80 | 126;
        f[h++] = n >> 8;
        f[h++] = n & 255;
    }
    // 客户端帧必须带掩码；用全 0 掩码，载荷原样。
    f[h++] = 0, f[h++] = 0, f[h++] = 0, f[h++] = 0;
    memcpy(f + h, p, n);
    if (wsc.write(f, h + n) != h + n) {
        wsc.stop();
        wsUp = pairUp = false;
    }
}
void linkSend(const char* p, size_t n)
{
    if (wsUp && !usbActive())
        wsSendFrame(1, p, n);
    else {
        Serial.write((const uint8_t*)p, n);
        Serial.write('\n');
    }
}
// 调试命令的回复：从哪条连接来的就发回哪条
bool replyWs = false;
void replyLine(const char* p, size_t n)
{
    if (replyWs)
        wsSendFrame(1, p, n);
    else {
        Serial.write((const uint8_t*)p, n);
        Serial.write('\n');
    }
}
void sendDoc(JsonDocument& d)
{
    static char buf[640];
    size_t n = serializeJson(d, buf, sizeof(buf));
    linkSend(buf, n);
}
int batteryPct()
{
    float v = M5StackChan.getBatteryVoltage();
    return constrain((int)((v - 3.3f) / 0.9f * 100), 0, 100);
}
// 供电状态：0 用电池，1 插着电在充，2 插着电已充满。每秒读一次（读电源芯片要走 I2C）。
// 实测：插电时外部供电约 4.9V、电池电流为负（约 -0.19A）；拔掉后外部供电为 0、电池电流为正。
int powerState()
{
    static uint32_t at = 0;
    static int st = 0;
    if (!at || millis() - at > 1000) {
        at = millis() | 1;
        int n = M5.Power.getVBUSVoltage() < 4000 ? 0 : M5StackChan.getBatteryCurrent() < -0.03f ? 1 : 2;
        if (n != st) st = n, uiDirty = true;
    }
    return st;
}
void sendHello()
{
    JsonDocument d;
    d["t"] = "hello";
    d["v"] = 1;
    d["fw"] = FW_VERSION;
    d["vol"] = cfg.vol;
    d["dnd"] = cfg.dnd;
    d["link"] = wsUp && !usbActive() ? "wifi" : "usb";
    d["bat"] = batteryPct();
    d["pwr"] = powerState() == 0 ? "bat" : powerState() == 1 ? "chg" : "full";
    sendDoc(d);
    lastHelloTx = millis();
}
void sendCfg()
{
    JsonDocument d;
    d["t"] = "cfg";
    d["vol"] = cfg.vol;
    d["dnd"] = cfg.dnd;
    sendDoc(d);
}
void sendSimple(const char* t, const char* id, const char* k = nullptr, const char* v = nullptr)
{
    JsonDocument d;
    d["t"] = t;
    if (id) d["id"] = id;
    if (k) d[k] = v;
    sendDoc(d);
}

// ---------------------------------------------------------------- 声音 ----
void spkTake(int holdMs);
void tone2(int f, int ms)
{
    if (cfg.sound && !cfg.dnd && voice != VS_LISTEN) spkTake(ms + 300), M5.Speaker.tone(f, ms);
}
struct ToneStep {
    int f, ms;
};
ToneStep toneQ[6];
int toneN = 0, toneI = 0;
uint32_t toneNext = 0;
void playTones(std::initializer_list<ToneStep> l)
{
    toneN = 0;
    for (auto& s : l)
        if (toneN < 6) toneQ[toneN++] = s;
    toneI = 0;
    toneNext = millis();
}
void tickTones()
{
    if (toneI < toneN && millis() >= toneNext) {
        tone2(toneQ[toneI].f, toneQ[toneI].ms);
        toneNext = millis() + toneQ[toneI].ms + 40;
        toneI++;
    }
}

// ---------------------------------------------------------------- 舵机 ----
struct Key {
    int x, y, speed, ms;
};
Key motionQ[10];
int motionN = 0, motionI = 0;
uint32_t motionNext = 0, torqueOffAt = 0, motionPausedUntil = 0;
int poseY = 0;

void playMotion(std::initializer_list<Key> l)
{
    if (!cfg.motion || cfg.dnd || millis() < motionPausedUntil) return;
    motionN = 0;
    for (auto& k : l)
        if (motionN < 10) motionQ[motionN++] = k;
    motionI = 0;
    motionNext = millis();
}
void tickMotion()
{
    if (motionI < motionN && millis() >= motionNext) {
        auto& k = motionQ[motionI++];
        M5StackChan.Motion.move(constrain(k.x, -600, 600), constrain(k.y, 50, 700), k.speed);
        poseY = k.y;
        motionNext = millis() + k.ms;
        torqueOffAt = motionI >= motionN ? millis() + k.ms + 600 : 0;
    }
    if (torqueOffAt && millis() >= torqueOffAt) {
        M5StackChan.Motion.setTorqueEnabled(false);
        torqueOffAt = 0;
    }
}
void motionAbort()
{
    motionN = motionI = 0;
    M5StackChan.Motion.setTorqueEnabled(false);
    torqueOffAt = 0;
}
void actNod() { playMotion({{0, 300, 500, 450}, {0, 120, 600, 300}, {0, 300, 600, 300}, {0, 120, 600, 300}, {0, 250, 500, 500}}); }
void actShake() { playMotion({{200, 250, 600, 350}, {-200, 250, 600, 450}, {0, 250, 500, 500}}); }
void actAttention() { playMotion({{0, 420, 400, 700}, {120, 420, 400, 400}, {-120, 420, 400, 500}, {0, 420, 400, 500}}); }
void actLookUp() { playMotion({{0, 400, 400, 800}}); }
void actWork() { playMotion({{0, 120, 300, 900}}); }
void actRest() { playMotion({{0, 200, 300, 900}}); }

// ---------------------------------------------------------------- 语音 ----
constexpr int MIC_N = 640;
int16_t* micBuf[4];
int micIdx = 0, micSubmitted = 0;
constexpr int RING = 48000;  // 3 秒
int16_t* ring;
int ringHead = 0, ringTail = 0;
constexpr int PLAY_N = 960;
int16_t playBuf[3][PLAY_N];
int playIdx = 0;
uint32_t lastAuRx = 0;
// 播放前先攒一段再开始，断流后也重新攒，避免开头一卡一卡。
int gPrebuf = 4000;  // 采样数，250ms
bool playArmed = false;
int urCount = 0, urLastMs = 0, urFirstMs = 0;  // 断流统计（调试用）
uint32_t speakT0 = 0;
int dryCount = 0, dryFirstMs = 0, dryLastMs = 0, loopMaxMs = 0;  // 数据够但喇叭空了：主循环太慢
uint32_t lastTickVoice = 0;
uint32_t voiceMuteUntil = 0;  // 这之前上行的音频填零（唤醒后抬头的舵机声会被电脑当成有人说话）

int ringCount() { return (ringHead - ringTail + RING) % RING; }
// 播放由单独的任务喂喇叭（见 audioTask）：主循环画一帧屏幕要上百毫秒，在主循环里喂会让喇叭断粮。
// 环形缓冲、喇叭/麦克风切换都在这把锁里做。
SemaphoreHandle_t audioMx = nullptr;
struct AudioLock {
    AudioLock() { xSemaphoreTake(audioMx, portMAX_DELAY); }
    ~AudioLock() { xSemaphoreGive(audioMx); }
};
void ringPush(const int16_t* s, int n)
{
    AudioLock lk;
    for (int i = 0; i < n; i++) {
        int nx = (ringHead + 1) % RING;
        if (nx == ringTail) return;
        ring[ringHead] = s[i];
        ringHead = nx;
    }
}
// 麦克风和喇叭共用一路 I2S，同一时刻只能开一个。micOwner 记录麦克风现在归谁，只在 AudioLock 里改。
enum MicOwner : uint8_t { MO_NONE, MO_WAKE, MO_VOICE };
volatile MicOwner micOwner = MO_NONE;
// 喇叭刚打开就马上关掉，会让 M5Unified 的 spk_task（栈很小）在启动途中被拆掉而栈溢出重启。
// 所以统一从这里开，记下时间；要关之前至少隔 SPK_SETTLE_MS。
constexpr uint32_t SPK_SETTLE_MS = 250;
volatile uint32_t spkBegunAt = 0;
volatile uint32_t wakeHoldUntil = 0;  // 这之前唤醒检测不把麦克风收回去
void spkBegin()
{
    M5.Speaker.begin();
    M5.Speaker.setVolume(cfg.sound ? gVol : 0);
    spkBegunAt = millis();
    if ((int32_t)(wakeHoldUntil - (spkBegunAt + 700)) < 0) wakeHoldUntil = spkBegunAt + 700;
}
void spkEnd()
{
    if (M5.Speaker.isEnabled())
        while (millis() - spkBegunAt < SPK_SETTLE_MS) vTaskDelay(pdMS_TO_TICKS(10));
    M5.Speaker.end();
}
void micStart()
{
    AudioLock lk;
    if (micOwner == MO_WAKE) M5.Mic.end();  // 从唤醒检测手里接过来，重新开一遍
    spkEnd();
    M5.Mic.begin();
    micOwner = MO_VOICE;
    micIdx = micSubmitted = 0;
}
void micStop()
{
    AudioLock lk;
    if (micOwner == MO_WAKE) return;  // 待机时麦克风归唤醒检测，不是这一轮对话开的
    if (M5.Mic.isEnabled()) {
        M5.Mic.end();
        spkBegin();
    }
    micOwner = MO_NONE;
}

// ---------------------------------------------------------------- 唤醒词 ----
// 待机时麦克风常开，声音只在机器人本机喂给乐鑫 ESP-SR 的 WakeNet，不发给电脑；听到唤醒词等同于摸头。
// 要响提示音或播放时先把麦克风让出来（spkTake），安静下来后 wakeTask 再收回去。
// 免打扰、对话进行中、有授权卡片、没连上电脑时麦克风是关的。
struct WakeWord {
    const char* label;
    const char* model[2];  // models/ 下的目录名；两个都填时同时跑，任何一个判中都算
};
// 「你好小智」带两个模型：一个用合成语音训练（_tts），一个用真人录音训练。两个对不同嗓音各有长短，一起听。
const WakeWord WAKE_WORDS[] = {{"你好小智", {"wn9_nihaoxiaozhi_tts", "wn9_nihaoxiaozhi"}}, {"Hi Stack Chan", {"wn9_histackchan_tts3", nullptr}}};
constexpr int WAKE_WORD_N = sizeof(WAKE_WORDS) / sizeof(WAKE_WORDS[0]);
srmodel_list_t* wkModels = nullptr;
const esp_wn_iface_t* wkNet[2] = {nullptr, nullptr};
model_iface_data_t* wkData[2] = {nullptr, nullptr};
float wkThrBase[2] = {0, 0};  // 模型自带的门限
int wkLoaded = -1;  // 已装载的是哪个（和 cfg.wake 同一套编号），-1 还没试过
int wkErr = 0;  // 0 正常 1 没有模型分区或分区是空的 2 分区里没有这个模型 3 创建失败
int wkChunk = 0;
int16_t* wkBuf[4];
int16_t* wkTmp = nullptr;
volatile bool wakeHit = false;
bool wakeUiBusy = false;  // 正在屏幕上输入（Wi-Fi 子页面）时不开麦克风
// 计数分三层：检测器判中（wkDet，按模型）→ 主循环收到（wkHits）→ 真的开始了对话（wkStarted）/ 被条件挡掉（wkBlocked）
uint32_t wkFrames = 0, wkUsSum = 0, wkUsMax = 0, wkHits = 0, wkSwitches = 0, wkSwitchUsMax = 0;
uint32_t wkDet[2] = {0, 0}, wkStarted = 0, wkBlocked = 0;
const char* wkBlockWhy = "";
int wkPeak = 0, wkPeakMax = 0, wkClip = 0;
int wkGain = 1;  // 喂给检测之前的软件增益（倍数）。实测大于 1 会削波、命中率反而下降，保持 1
int wkMask = 3;  // 调试用：位 0 / 位 1 分别开关两个模型
bool wkCountOnly = false;  // 调试用：只计数，不真的开始对话（重启后复位）
constexpr int8_t WAKE_SENS_DEFAULT = 5;  // 用合成语音测：0 档 6/8，5 档 7/8，10 档没有再多，近音句「你好小张」从 5 档起会误触发
int8_t wkSens = WAKE_SENS_DEFAULT;  // 灵敏度：门限 = 模型自带的门限 − wkSens/100。正数更容易唤醒也更容易误唤醒。存 NVS（wksens）
volatile bool wkSensDirty = false;
// 调试用：把喂给检测器的声音录一段传回电脑
int16_t* wkRec = nullptr;
volatile int wkRecLen = 0, wkRecPos = 0;  // 采样数；Pos == Len 且 Len > 0 表示录完待发
volatile bool wkRecReady = false;
bool wkRecWs = false;

void spkTake(int holdMs)
{
    AudioLock lk;
    wakeHoldUntil = millis() + holdMs;
    if (micOwner == MO_WAKE) {
        uint32_t t0 = micros();
        M5.Mic.end();
        spkBegin();
        micOwner = MO_NONE;
        wkSwitches++;
        wkSwitchUsMax = max<uint32_t>(wkSwitchUsMax, micros() - t0);
    }
}
void wakeApplySens()
{
    for (int m = 0; m < 2; m++) {
        if (!wkData[m]) continue;
        // 0 档用库的 reset 回到模型自带的门限（set 再 get 读回来的数会差一点，不拿它当「原样」）
        if (wkSens == 0) wkNet[m]->reset_det_threshold(wkData[m]);
        else wkNet[m]->set_det_threshold(wkData[m], constrain(wkThrBase[m] - wkSens / 100.0f, 0.4f, 0.9999f), 1);
    }
    wkSensDirty = false;
}
void wakeLoad(int n)
{
    for (int m = 0; m < 2; m++)
        if (wkData[m]) wkNet[m]->destroy(wkData[m]), wkData[m] = nullptr;
    wkLoaded = n;
    wkErr = 0;
    if (n <= 0 || n > WAKE_WORD_N) return;
    if (!wkModels) {
        // 分区没烧过模型时里面是 0xFF，先看一眼开头的模型个数，免得库去解析垃圾数据
        const esp_partition_t* part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "model");
        uint32_t num = 0;
        if (!part || esp_partition_read(part, 0, &num, 4) != ESP_OK || num == 0 || num > 8) {
            wkErr = 1;
            return;
        }
        wkModels = esp_srmodel_init("model");
        if (!wkModels) {
            wkErr = 1;
            return;
        }
    }
    for (int m = 0; m < 2; m++) {
        const char* name = WAKE_WORDS[n - 1].model[m];
        if (!name) continue;
        bool found = false;
        for (int i = 0; i < wkModels->num; i++) found |= !strcmp(wkModels->model_name[i], name);
        if (!found) {
            if (m == 0) wkErr = 2;
            continue;
        }
        wkNet[m] = esp_wn_handle_from_name(name);
        wkData[m] = wkNet[m] ? wkNet[m]->create(name, DET_MODE_95) : nullptr;
        if (!wkData[m]) {
            if (m == 0) wkErr = 3;
            continue;
        }
        wkThrBase[m] = wkNet[m]->get_det_threshold(wkData[m], 1);
        if (m == 0) wkChunk = min(wkNet[m]->get_samp_chunksize(wkData[m]), 1024);
        else if (wkNet[m]->get_samp_chunksize(wkData[m]) != wkChunk) wkNet[m]->destroy(wkData[m]), wkData[m] = nullptr;  // 帧长不同就不一起跑
    }
    if (!wkData[0]) {
        if (!wkErr) wkErr = 3;
        if (wkData[1]) wkNet[1]->destroy(wkData[1]), wkData[1] = nullptr;
        return;
    }
    wakeApplySens();
    for (auto& b : wkBuf)
        if (!b) b = (int16_t*)heap_caps_malloc(1024 * 2, MALLOC_CAP_DEFAULT);
    if (!wkTmp) wkTmp = (int16_t*)heap_caps_malloc(1024 * 2, MALLOC_CAP_DEFAULT);
}
bool wakeWanted()
{
    return !otaState && cfg.wake && cfg.wake == wkLoaded && wkData[0] && !cfg.dnd && voice == VS_IDLE && askCount == 0 && !wakeUiBusy && online() &&
           toneI >= toneN && ringHead == ringTail && (int32_t)(millis() - wakeHoldUntil) >= 0;
}
void wakeTask(void*)
{
    int idx = 0, submitted = 0, skip = 0;
    for (;;) {
        if (cfg.wake != wkLoaded && micOwner != MO_WAKE) wakeLoad(cfg.wake);
        if (wkSensDirty) wakeApplySens();
        int16_t* done[2];
        int nDone = 0;
        {
            AudioLock lk;
            bool want = wakeWanted();
            if (want && micOwner == MO_NONE && !M5.Speaker.isPlaying() && millis() - spkBegunAt > 600) {
                uint32_t t0 = micros();
                M5.Speaker.end();
                M5.Mic.begin();
                micOwner = MO_WAKE;
                idx = submitted = 0;
                // 刚切过来的头 1.3 秒照常喂给检测，但不认命中：一是开关噪声，二是模型里还留着上一次的状态
                // （两个模型里一个先判中后就停喂了，另一个会在恢复后「迟到」判中）。库的 clean() 不能用，会访问空指针。
                skip = 40;
                wkSwitchUsMax = max<uint32_t>(wkSwitchUsMax, micros() - t0);
            } else if (!want && micOwner == MO_WAKE) {
                M5.Mic.end();
                spkBegin();
                micOwner = MO_NONE;
            }
            if (micOwner == MO_WAKE) {
                while (M5.Mic.isRecording() < 2) {
                    if (!M5.Mic.record(wkBuf[idx], wkChunk, 16000)) break;
                    submitted++;
                    if (submitted > 2 && nDone < 2) done[nDone++] = wkBuf[(idx + 2) % 4];  // 两次之前交的那块已经录满
                    idx = (idx + 1) % 4;
                }
            }
        }
        for (int i = 0; i < nDone; i++) {
            if (wakeHit) continue;  // 命中后等主循环处理完再继续听
            int peak = 0;
            for (int k = 0; k < wkChunk; k++) {
                int v = done[i][k] * wkGain;
                if (v > 32767 || v < -32768) wkClip++;
                done[i][k] = constrain(v, -32768, 32767);
                peak = max(peak, abs(v));
            }
            if (peak >= 32700 && wkGain == 1) wkClip++;
            wkPeak = max(peak, wkPeak - (wkPeak >> 4));
            wkPeakMax = max(wkPeakMax, peak);
            if (wkRec && wkRecPos < wkRecLen) {
                int n = min(wkChunk, wkRecLen - wkRecPos);
                memcpy(wkRec + wkRecPos, done[i], n * 2);
                wkRecPos += n;
                if (wkRecPos >= wkRecLen) wkRecReady = true;
            }
            uint32_t t0 = micros();
            bool hit = false;
            for (int m = 0; m < 2; m++) {
                if (!wkData[m] || !(wkMask & (1 << m))) continue;
                memcpy(wkTmp, done[i], wkChunk * 2);  // 检测函数的参数不是 const，各给一份
                if (wkNet[m]->detect(wkData[m], wkTmp) > 0 && skip == 0) wkDet[m]++, hit = true;
            }
            if (skip > 0) skip--;
            uint32_t us = micros() - t0;
            wkFrames++, wkUsSum += us, wkUsMax = max(wkUsMax, us);
            if (hit) wakeHit = true, skip = 40;  // 主循环里的 tickWake 接手
        }
        vTaskDelay(pdMS_TO_TICKS(micOwner == MO_WAKE ? 6 : 30));
    }
}
void sendAudio(const int16_t* s, int n)
{
    static char msg[940] = "{\"t\":\"au\",\"d\":\"";
    const size_t pre = 15;
    size_t out = 0;
    if (mbedtls_base64_encode((unsigned char*)msg + pre, sizeof(msg) - pre - 3, &out, (const unsigned char*)s, n * 2)) return;
    msg[pre + out] = '"';
    msg[pre + out + 1] = '}';
    linkSend(msg, pre + out + 2);
}
void voiceStart()
{
    if (otaState) return;  // 升级期间不开对话
    if (!online()) {
        snprintf(banner, sizeof(banner), "未连接电脑");
        bannerUntil = millis() + 2000;
        return;
    }
    if (cfg.sound && !cfg.dnd) {
        spkTake(400);
        M5.Speaker.tone(1320, 90);
        delay(130);
    }
    JsonDocument d;
    d["t"] = "voice";
    d["op"] = "start";
    d["target"] = voiceTarget ? "codex" : "claude";
    sendDoc(d);
    voice = VS_LISTEN;
    voiceText[0] = 0;
    voiceHadSpeech = voiceEndPending = voiceFollowUp = false;
    {
        AudioLock lk;
        ringHead = ringTail = 0;
    }
    micStart();
    actLookUp();
}
void voiceOp(const char* op)
{
    JsonDocument d;
    d["t"] = "voice";
    d["op"] = op;
    sendDoc(d);
}
void voiceToIdle()
{
    micStop();
    voice = VS_IDLE;
    voiceEndPending = false;
    voiceLevel = 0;
    actRest();
}
void audioPump()
{
    AudioLock lk;
    if (voice == VS_SPEAK || ringCount() > 0) {
        bool playing = M5.Speaker.isPlaying(0) > 0;
        if (voice == VS_SPEAK) {
            int dt = millis() - lastTickVoice;
            if (lastTickVoice && dt > loopMaxMs) loopMaxMs = dt;
            if (playArmed && !playing && ringCount() >= PLAY_N) {
                dryCount++;
                dryLastMs = millis() - speakT0;
                if (!dryFirstMs) dryFirstMs = dryLastMs;
            }
        }
        lastTickVoice = millis();
        if (playArmed && !playing && ringCount() < PLAY_N && !voiceEndPending && voice == VS_SPEAK) {
            // 喇叭里的播完了、新的还没到：记一次断流，重新攒缓冲
            playArmed = false;
            urCount++;
            urLastMs = millis() - speakT0;
            if (!urFirstMs) urFirstMs = urLastMs;
        }
        if (!playArmed && (ringCount() >= gPrebuf || voiceEndPending || (ringCount() > 0 && millis() - lastAuRx > 200))) playArmed = true;
        while (playArmed && M5.Speaker.isEnabled() && M5.Speaker.isPlaying(0) < 2) {
            int avail = ringCount();
            bool flush = voiceEndPending || millis() - lastAuRx > 200;
            if (avail < PLAY_N && !(flush && avail > 0)) break;
            int n = min(avail, PLAY_N);
            int16_t* b = playBuf[playIdx];
            playIdx = (playIdx + 1) % 3;
            int peak = 0;
            for (int i = 0; i < n; i++) {
                b[i] = ring[ringTail];
                ringTail = (ringTail + 1) % RING;
                peak = max(peak, abs((int)b[i]));
            }
            voiceLevel = peak;
            if (!cfg.dnd) M5.Speaker.playRaw(b, n, 16000, false, 1, 0, false);
        }
    }
}
void audioTask(void*)
{
    for (;;) {
        audioPump();
        vTaskDelay(pdMS_TO_TICKS(8));
    }
}
void tickVoice()
{
    if (voice == VS_LISTEN && micOwner == MO_VOICE && M5.Mic.isEnabled()) {
        while (M5.Mic.isRecording() < 2) {
            if (!M5.Mic.record(micBuf[micIdx], MIC_N, 16000)) break;
            micSubmitted++;
            if (micSubmitted > 2) {
                int16_t* done = micBuf[(micIdx + 2) % 4];
                int peak = 0;
                for (int i = 0; i < MIC_N; i++) peak = max(peak, abs((int)done[i]));
                voiceLevel = peak;
                if ((int32_t)(millis() - voiceMuteUntil) < 0) memset(done, 0, MIC_N * 2), voiceLevel = 0;
                sendAudio(done, 320);
                sendAudio(done + 320, 320);
            }
            micIdx = (micIdx + 1) % 4;
        }
    }
    if (voice == VS_SPEAK && voiceEndPending && ringCount() == 0 && !M5.Speaker.isPlaying(0)) {
        bool again = voiceHadSpeech;
        {
            JsonDocument u;  // 播放统计，便于在电脑上看有没有断流
            u["t"] = "stat";
            u["ur"] = urCount;
            u["urFirst"] = urFirstMs;
            u["urLast"] = urLastMs;
            u["ms"] = millis() - speakT0;
            u["dry"] = dryCount;
            u["dryFirst"] = dryFirstMs;
            u["dryLast"] = dryLastMs;
            u["loopMax"] = loopMaxMs;
            sendDoc(u);
        }
        voiceToIdle();
        if (again) {
            voiceStart();  // 连续对话：说完后再听一轮
            voiceFollowUp = true;
        }
    }
}
void headTouched()
{
    lastTouchMs = millis();
    if (inputId[0]) {
        sendSimple("ack", inputId);
        inputId[0] = 0;
        return;
    }
    if (askCount > 0) return;  // 授权只能在屏幕上处理
    switch (voice) {
        case VS_IDLE: voiceStart(); break;
        case VS_LISTEN:
            voiceOp("stop");
            micStop();
            voice = VS_THINK;
            break;
        default:
            voiceOp("cancel");
            M5.Speaker.stop();
            {
        AudioLock lk;
        ringHead = ringTail = 0;
    }
            voiceToIdle();
            voiceStart();
            break;
    }
}

// ---------------------------------------------------------------- 协议 ----
int srcIndex(const char* s) { return s && !strcmp(s, "codex") ? 1 : 0; }
void cp(char* dst, size_t n, const char* src) { snprintf(dst, n, "%s", src ? src : ""); }

void removeAsk(int i)
{
    for (int j = i; j < askCount - 1; j++) asks[j] = asks[j + 1];
    if (askCount > 0) askCount--;
}
Session* findSession(const char* id, bool create)
{
    for (auto& s : sessions)
        if (s.used && !strcmp(s.id, id)) return &s;
    if (!create) return nullptr;
    for (auto& s : sessions)
        if (!s.used) {
            s.used = true;
            cp(s.id, sizeof(s.id), id);
            return &s;
        }
    return nullptr;
}
void showBanner(const char* txt, uint32_t ms = 3000, uint8_t kind = 0)
{
    cp(banner, sizeof(banner), txt);
    bannerAt = millis();
    bannerUntil = bannerAt + ms;
    bannerKind = kind;
}

void onQuota(JsonDocument& d)
{
    auto& q = quota[srcIndex(d["src"])];
    q.n = 0;
    for (JsonObject w : d["win"].as<JsonArray>()) {
        if (q.n >= 4) break;
        cp(q.win[q.n].id, sizeof(q.win[q.n].id), w["id"] | "?");
        q.win[q.n].pct = w["pct"] | 0;
        q.win[q.n].reset = w["reset"] | 0;
        q.n++;
    }
    q.stale = d["stale"] | false;
    q.auth = !strcmp(d["err"] | "", "auth");
    q.have = true;
    int top = 0;
    for (int i = 0; i < q.n; i++) top = max(top, q.win[i].pct);
    int lvl = top >= 95 ? 2 : top >= 85 ? 1 : 0;
    if (lvl > q.level) {
        char b[80];
        snprintf(b, sizeof(b), "%s 额度已用 %d%%", srcIndex(d["src"]) ? "Codex" : "Claude", top);
        showBanner(b, 4000, 2);
        playTones({{330, 300}});
    }
    q.level = lvl;
}
void onAsk(JsonDocument& d)
{
    const char* id = d["id"] | "";
    for (int i = 0; i < askCount; i++)
        if (!strcmp(asks[i].id, id)) {
            asks[i].deadline = millis() + (uint32_t)(d["ttl"] | 30) * 1000;
            return;
        }
    if (askCount >= 4) return;
    Ask& a = asks[askCount++];
    cp(a.id, sizeof(a.id), id);
    cp(a.title, sizeof(a.title), d["title"] | "");
    cp(a.body, sizeof(a.body), d["body"] | "");
    a.ttlMs = (uint32_t)(d["ttl"] | 30) * 1000;
    a.deadline = millis() + a.ttlMs;
    a.allow = true;
    if (d["opts"].is<JsonArray>()) {
        a.allow = false;
        for (JsonVariant o : d["opts"].as<JsonArray>())
            if (!strcmp(o | "", "allow")) a.allow = true;
    }
    Session* s = findSession(d["sid"] | "", false);
    cp(a.src, sizeof(a.src), s ? s->src : "claude");
    cp(a.proj, sizeof(a.proj), s ? s->name : "");
    lastTouchMs = millis();
    playTones({{988, 90}, {988, 90}});
    actAttention();
}
void onNote(JsonDocument& d)
{
    const char* kind = d["kind"] | "";
    lastTouchMs = millis();
    if (!strcmp(kind, "done")) {
        Session* s = findSession(d["sid"] | "", false);
        char b[100];
        snprintf(b, sizeof(b), "%s 完成", s ? s->name : "任务");
        showBanner(b, 3000, 1);
        happyUntil = millis() + 3000;
        playTones({{784, 110}, {1175, 160}});
        actNod();
        sendSimple("ack", d["id"] | "");
    } else {
        if (strcmp(inputId, d["id"] | "")) {
            playTones({{880, 140}});
            actLookUp();
        }
        cp(inputId, sizeof(inputId), d["id"] | "");
        cp(inputBody, sizeof(inputBody), d["body"] | "等待你的输入");
    }
}
void onVoice(JsonDocument& d)
{
    const char* st = d["state"] | "";
    if (d["text"].is<const char*>()) cp(voiceText, sizeof(voiceText), d["text"]);
    if (!strcmp(st, "listening")) return;
    if (!strcmp(st, "thinking")) {
        micStop();
        voice = VS_THINK;
        voiceHadSpeech = true;
    } else if (!strcmp(st, "speaking")) {
        micStop();
        if (voice != VS_SPEAK) playArmed = false, urCount = urFirstMs = urLastMs = dryCount = dryFirstMs = dryLastMs = loopMaxMs = 0, lastTickVoice = 0, speakT0 = millis();
        voice = VS_SPEAK;
        voiceHadSpeech = true;
        voiceEndPending = false;
    } else if (!strcmp(st, "idle")) {
        if (d["err"].is<const char*>()) {
            if (!voiceFollowUp) showBanner(d["err"], 4000, 2);  // 连续对话里没人接话不算错
            voiceHadSpeech = false;
        }
        if (voice == VS_SPEAK)
            voiceEndPending = true;
        else if (voice != VS_IDLE) {
            voiceHadSpeech = false;
            voiceToIdle();
        }
    }
}

void runDebug(JsonDocument& d);
void saveCfg();
void onSet(JsonDocument& d)
{
    const char* k = d["k"] | "";
    if (!strcmp(k, "vol")) {
        cfg.vol = constrain(d["v"] | 4, 0, 5);
        applyVol();
    } else if (!strcmp(k, "dnd"))
        cfg.dnd = d["v"] | false;
    else
        return;
    saveCfg();
    sendCfg();
}
void sendWifiState(const char* st)
{
    JsonDocument r;
    r["t"] = "wifi";
    r["state"] = st;
    if (wcfg.ssid[0]) r["ssid"] = wcfg.ssid;
    if (WiFi.status() == WL_CONNECTED) r["ip"] = WiFi.localIP().toString();
    sendDoc(r);
}
// 把扫描结果发给电脑：最多 12 个，整行不超过 1024 字节（中文网络名很长，放不下就少报几个）
void sendNets()
{
    static char buf[1024];
    JsonDocument r;
    r["t"] = "wifi";
    JsonArray arr = r["nets"].to<JsonArray>();
    for (int i = 0; i < netCount; i++) {
        JsonObject o = arr.add<JsonObject>();
        o["ssid"] = nets[i].ssid;
        o["rssi"] = nets[i].rssi;
        o["lock"] = nets[i].lock;
        if (measureJson(r) > 1000) {
            arr.remove(arr.size() - 1);
            break;
        }
    }
    netsLineLen = serializeJson(r, buf, sizeof(buf));
    linkSend(buf, netsLineLen);
}
// 异步扫描，不卡主循环；结果在 tickScan 里收
void startScan(bool reply)
{
    scanReply |= reply;
    if (scanState == 1) return;
    if (WiFi.getMode() == WIFI_MODE_NULL) WiFi.mode(WIFI_STA);
    if (WiFi.status() != WL_CONNECTED) WiFi.disconnect();  // 正在反复重连时扫不了
    int r = WiFi.scanNetworks(true, false);
    scanAt = millis();
    uiDirty = true;
    if (r == WIFI_SCAN_FAILED) {
        scanState = 3, netCount = 0;
        if (scanReply) sendNets();
        scanReply = false;
    } else
        scanState = 1;
}
void tickScan()
{
    if (scanState != 1) return;
    int n = WiFi.scanComplete();
    if (n == WIFI_SCAN_RUNNING && millis() - scanAt < 15000) return;
    netCount = 0;
    for (int i = 0; i < n; i++) {  // 去掉隐藏的和重名的（留信号强的），按信号排序，最多 12 个
        String ss = WiFi.SSID(i);
        int rssi = WiFi.RSSI(i);
        if (!ss.length() || ss.length() > 32) continue;
        int at = -1;
        for (int k = 0; k < netCount; k++)
            if (ss == nets[k].ssid) at = k;
        if (at >= 0) {
            if (rssi <= nets[at].rssi) continue;
            for (int k = at; k + 1 < netCount; k++) nets[k] = nets[k + 1];
            netCount--;
        }
        int pos = netCount;
        while (pos > 0 && nets[pos - 1].rssi < rssi) pos--;
        if (pos >= 12) continue;
        if (netCount < 12) netCount++;
        for (int k = netCount - 1; k > pos; k--) nets[k] = nets[k - 1];
        cp(nets[pos].ssid, sizeof(nets[pos].ssid), ss.c_str());
        nets[pos].rssi = constrain(rssi, -127, 0);
        nets[pos].lock = WiFi.encryptionType(i) != WIFI_AUTH_OPEN;
    }
    WiFi.scanDelete();
    scanState = n >= 0 ? 2 : 3;
    wifiLastBegin = millis() - 30000;  // 扫完马上接着连原来的网络
    if (scanReply) sendNets();
    scanReply = false;
    uiDirty = true;
}
bool jobRunning();
volatile bool jobAbort = false;
void wsDrop()  // 断开 Wi-Fi 上的连接；后台正在握手时让它自己收尾
{
    if (jobRunning())
        jobAbort = true;
    else
        wsc.stop();
    wsUp = pairUp = false;
}
// 换一个网络（屏幕上选的，或电脑发来的）。密钥和电脑地址另外管
void wifiJoin(const char* ssid, const char* pass)
{
    cp(wcfg.ssid, sizeof(wcfg.ssid), ssid);
    cp(wcfg.pass, sizeof(wcfg.pass), pass);
    prefs.putString("wssid", wcfg.ssid), prefs.putString("wpass", wcfg.pass);
    wsDrop();
    wifiFailReason = 0;
    pairStopped = false, pcState = PC_IDLE;
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.disconnect();
    WiFi.begin(wcfg.ssid, wcfg.pass);
    wifiLastBegin = millis();
    uiDirty = true;
}
// 屏幕上的"忘记此网络"：只忘网络名和密码，和电脑的配对留着
void wifiForget()
{
    wcfg.ssid[0] = wcfg.pass[0] = 0;
    prefs.remove("wssid"), prefs.remove("wpass");
    wsDrop();
    WiFi.disconnect(true);
    pcState = PC_IDLE, pairStopped = false, wifiFailReason = 0;
    sendWifiState("cleared");
    uiDirty = true;
}
void onWifi(JsonDocument& d)
{
    bool clear = d["clear"] | false, scan = d["scan"] | false, set = d["ssid"].is<const char*>();
    if (!clear && !scan && !set) {  // 查询：串口和 Wi-Fi 上都答
        sendWifiState(!wcfg.ssid[0] ? "none" : WiFi.status() == WL_CONNECTED ? "up" : "down");
        return;
    }
    if (!lineFromUsb) return;  // 只接受 USB 上来的配网，局域网里的连接不能改它
    if (clear) {
        wcfg = WifiCfg();
        prefs.remove("wssid"), prefs.remove("wpass"), prefs.remove("whost"), prefs.remove("wkey"), prefs.remove("wport");
        wsDrop();
        WiFi.disconnect(true);
        pcState = PC_IDLE, pairStopped = keyBad = false, wifiFailReason = 0;
        sendWifiState("cleared");
        uiDirty = true;
        return;
    }
    if (scan) {
        startScan(true);
        return;
    }
    cp(wcfg.host, sizeof(wcfg.host), d["host"] | "");
    cp(wcfg.key, sizeof(wcfg.key), d["key"] | "");
    wcfg.port = d["port"] | 8765;
    prefs.putString("whost", wcfg.host), prefs.putString("wkey", wcfg.key), prefs.putUShort("wport", wcfg.port);
    keyBad = false;
    wifiJoin(d["ssid"] | "", d["pass"] | "");
    sendWifiState("saved");
}

// ---------------------------------------------------------------- 无线升级 ----
// 电脑发 {"t":"ota","op":"start",...}，机器人经 Wi-Fi 用明文 HTTP（局域网）把固件拉下来写进空闲的 app 槽位，
// 边下边算 SHA-256，对上了才切换启动分区。下载在单独的任务里，主循环只管进度、屏幕和上报。
// 回滚：引导程序开了 app rollback（CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE）。新固件第一次启动处于「待确认」，
// 3 分钟内收到电脑的消息（USB 或 Wi-Fi）才确认；超时主动回滚；期间任何复位（崩溃、断电）引导程序也会回到旧固件。
struct Ota {
    char host[64] = "", path[96] = "", sha[65] = "";
    uint16_t port = 0;
    uint32_t size = 0;
    volatile uint32_t got = 0;
    int sentPct = -5, shownPct = -1;
    char why[12] = "";
    bool viaUsb = true;
    uint32_t doneAt = 0;
} ota;
bool otaPendingVerify = false;  // 这次启动是刚升级上来的，还没确认
void otaSend(JsonDocument& d)
{
    static char buf[160];
    size_t n = serializeJson(d, buf, sizeof(buf));
    if (ota.viaUsb || usbActive() || !wsUp) {
        Serial.write((const uint8_t*)buf, n);
        Serial.write('\n');
    } else
        wsSendFrame(1, buf, n);
}
void otaReply(const char* op, const char* why = nullptr, int pct = -1)
{
    JsonDocument d;
    d["t"] = "ota";
    d["op"] = op;
    if (why) d["why"] = why;
    if (pct >= 0) d["pct"] = pct;
    otaSend(d);
}
void otaFail(const char* why)
{
    cp(ota.why, sizeof(ota.why), why);
    otaState = 3;
}
void otaTask(void*)
{
    WiFiClient c;
    esp_ota_handle_t h = 0;
    bool begun = false;
    uint8_t* buf = (uint8_t*)heap_caps_malloc(4096, MALLOC_CAP_SPIRAM);
    const esp_partition_t* part = esp_ota_get_next_update_partition(nullptr);
    SHA256Builder sha;
    do {
        if (!buf || !part) {
            otaFail("write");
            break;
        }
        if (!c.connect(ota.host, ota.port, 5000)) {
            otaFail("http");
            break;
        }
        c.setNoDelay(true);
        c.printf("GET %s HTTP/1.1\r\nHost: %s:%u\r\nAuthorization: Bearer %s\r\nConnection: close\r\n\r\n", ota.path, ota.host, ota.port, wcfg.key);
        // 响应头：只要状态码；逐行读到空行
        char ln[128];
        int n = 0, code = 0, lines = 0;
        bool headDone = false;
        uint32_t t0 = millis();
        while (!headDone && millis() - t0 < 10000) {
            if (!c.available()) {
                if (!c.connected()) break;
                vTaskDelay(pdMS_TO_TICKS(5));
                continue;
            }
            char ch = c.read();
            if (ch == '\n') {
                ln[n] = 0;
                if (lines++ == 0) code = !strncmp(ln, "HTTP/1.", 7) ? atoi(ln + 9) : 0;
                else if (n == 0) headDone = true;
                n = 0;
            } else if (ch != '\r' && n < (int)sizeof(ln) - 1)
                ln[n++] = ch;
        }
        if (!headDone || code != 200) {
            otaFail("http");
            break;
        }
        if (esp_ota_begin(part, OTA_WITH_SEQUENTIAL_WRITES, &h) != ESP_OK) {
            otaFail("write");
            break;
        }
        begun = true;
        sha.begin();
        uint32_t last = millis();
        bool bad = false;
        while (ota.got < ota.size) {
            int av = c.available();
            if (av <= 0) {
                if (!c.connected() || millis() - last > 15000) {  // 对面关了或 15 秒没数据
                    otaFail("http");
                    bad = true;
                    break;
                }
                vTaskDelay(pdMS_TO_TICKS(5));
                continue;
            }
            int want = min<uint32_t>(min(av, 4096), ota.size - ota.got);
            int r = c.read(buf, want);
            if (r <= 0) continue;
            last = millis();
            sha.add(buf, r);
            if (esp_ota_write(h, buf, r) != ESP_OK) {
                otaFail("write");
                bad = true;
                break;
            }
            ota.got += r;
        }
        if (bad) break;
        sha.calculate();
        if (strcasecmp(sha.toString().c_str(), ota.sha)) {  // 内容不对：丢掉，不切换
            otaFail("sha");
            break;
        }
        begun = false;
        if (esp_ota_end(h) != ESP_OK || esp_ota_set_boot_partition(part) != ESP_OK) {  // end 会再校验一遍镜像格式
            otaFail("write");
            break;
        }
        otaState = 2;
    } while (false);
    if (begun) esp_ota_abort(h);
    c.stop();
    if (buf) heap_caps_free(buf);
    vTaskDelete(nullptr);
}
void onOta(JsonDocument& d)
{
    if (strcmp(d["op"] | "", "start")) return;
    bool busyNow = otaState != 0;
    if (!busyNow) ota.viaUsb = lineFromUsb;
    const char* host = d["host"] | "";
    const char* path = d["path"] | "";
    const char* sha = d["sha256"] | "";
    uint32_t size = d["size"] | 0u;
    const esp_partition_t* part = esp_ota_get_next_update_partition(nullptr);
    bool charging = powerState() != 0;
    const char* why = busyNow || voice != VS_IDLE || askCount > 0 ? "busy"
                      : batteryPct() < 30 && !charging           ? "battery"
                      : WiFi.status() != WL_CONNECTED            ? "nowifi"
                      : !wcfg.key[0]                             ? "nokey"
                      : size == 0 || !part || size > part->size  ? "size"
                      : !host[0] || strlen(host) >= sizeof(ota.host) || path[0] != '/' || strlen(path) >= sizeof(ota.path) || strlen(sha) != 64 ? "args"
                                                                 : nullptr;
    if (why) {
        if (busyNow) {  // 已经在升级：只回这一条，不打断正在跑的
            JsonDocument e;
            e["t"] = "ota", e["op"] = "err", e["why"] = why;
            static char b[80];
            size_t n = serializeJson(e, b, sizeof(b));
            bool save = replyWs;
            replyWs = !lineFromUsb;
            replyLine(b, n);
            replyWs = save;
        } else
            otaReply("err", why);
        return;
    }
    cp(ota.host, sizeof(ota.host), host);
    cp(ota.path, sizeof(ota.path), path);
    cp(ota.sha, sizeof(ota.sha), sha);
    ota.port = d["port"] | 8765;
    ota.size = size;
    ota.got = 0;
    ota.sentPct = -5, ota.shownPct = -1;
    otaState = 1;
    motionAbort();
    if (xTaskCreatePinnedToCore(otaTask, "ota", 8192, nullptr, 2, nullptr, 0) != pdPASS) {
        otaState = 0;
        otaReply("err", "write");
        return;
    }
    otaReply("prog", nullptr, 0);
    ota.sentPct = 0;
    uiDirty = true;
}
void tickOta()
{
    if (otaPendingVerify) {
        if (everRx) {  // 收到过电脑的消息（USB 或 Wi-Fi 上的都算）：新固件能用，确认下来
            esp_ota_mark_app_valid_cancel_rollback();
            otaPendingVerify = false;
        } else if (millis() > 180000)
            esp_ota_mark_app_invalid_rollback_and_reboot();  // 3 分钟联系不上电脑：回到上一个固件
    }
    if (otaState == 1) {
        int pct = ota.size ? (int)((uint64_t)ota.got * 100 / ota.size) : 0;
        if (pct >= ota.sentPct + 5 && pct < 100) {
            ota.sentPct = pct - pct % 5;
            otaReply("prog", nullptr, ota.sentPct);
        }
    } else if (otaState == 3) {
        otaReply("err", ota.why);
        otaState = 0;
        lastTouchMs = millis();
        uiDirty = true;
    } else if (otaState == 2) {
        if (!ota.doneAt) {
            otaReply("prog", nullptr, 100);
            otaReply("done");
            ota.doneAt = millis();
        } else if (millis() - ota.doneAt > 1200) {
            Serial.flush();
            wsc.stop();
            ESP.restart();
        }
    }
}

void onLine(char* line, int len)
{
    static const char AU[] = "{\"t\":\"au\",\"d\":\"";
    if (len > 20 && !strncmp(line, AU, sizeof(AU) - 1)) {
        char* b = line + sizeof(AU) - 1;
        char* e = strchr(b, '"');
        if (!e) return;
        static unsigned char pcm[720];
        size_t out = 0;
        if (mbedtls_base64_decode(pcm, sizeof(pcm), &out, (unsigned char*)b, e - b) == 0) {
            ringPush((int16_t*)pcm, out / 2);
            lastAuRx = millis();
        }
        lastRxMs = millis();
        return;
    }
    if (line[0] != '{') return;
    JsonDocument d;
    if (deserializeJson(d, line, len)) return;
    const char* t = d["t"] | "";
    lastRxMs = millis();
    uiDirty = true;
    if (strcmp(t, "dbg")) everRx = true;
    if (!strcmp(t, "hello")) {
        if (d["time"].is<uint32_t>()) {
            epochBase = d["time"];
            epochAtMs = millis();
        }
        if (millis() - lastHelloTx > 2000) sendHello();
    } else if (!strcmp(t, "quota"))
        onQuota(d);
    else if (!strcmp(t, "session")) {
        const char* st = d["state"] | "idle";
        Session* s = findSession(d["id"] | "", strcmp(st, "ended") != 0);
        if (!s) return;
        if (!strcmp(st, "ended")) {
            s->used = false;
            return;
        }
        bool wasWorking = !strcmp(s->state, "working");
        cp(s->src, sizeof(s->src), d["src"] | "claude");
        cp(s->name, sizeof(s->name), d["name"] | "?");
        cp(s->state, sizeof(s->state), st);
        if (!wasWorking && !strcmp(st, "working") && voice == VS_IDLE && askCount == 0) actWork();
    } else if (!strcmp(t, "ask")) {
        if (otaState)
            sendSimple("answer", d["id"] | "", "choice", "pc");  // 升级期间不显示卡片，让它回电脑处理
        else
            onAsk(d);
    }
    else if (!strcmp(t, "note"))
        onNote(d);
    else if (!strcmp(t, "cancel")) {
        const char* id = d["id"] | "";
        for (int i = 0; i < askCount; i++)
            if (!strcmp(asks[i].id, id)) {
                removeAsk(i);
                break;
            }
        if (!strcmp(inputId, id)) inputId[0] = 0;
    } else if (!strcmp(t, "voice"))
        onVoice(d);
    else if (!strcmp(t, "set"))
        onSet(d);
    else if (!strcmp(t, "wifi"))
        onWifi(d);
    else if (!strcmp(t, "ota"))
        onOta(d);
    else if (!strcmp(t, "dbg"))
        runDebug(d);
}

void pollSerial()
{
    static char line[1200];
    static int n = 0;
    static bool overflow = false;
    int budget = 6000;
    while (budget-- > 0 && Serial.available()) {
        char c = Serial.read();
        if (c == '\n') {
            line[n] = 0;
            if (!overflow && n > 0) {
                if (line[0] == '{') everUsb = true, lastUsbRxMs = millis();
                lineFromUsb = true;
                onLine(line, n);
            }
            n = 0;
            overflow = false;
        } else if (n < (int)sizeof(line) - 1)
            line[n++] = c;
        else
            overflow = true;
    }
}

// ---------------------------------------------------------------- Wi-Fi ----
// 连电脑（解析地址、TCP 连接、WebSocket 握手）最长要好几秒，放到一次性的后台任务里做，不卡屏幕和触摸。
// 任务跑着的时候主循环不碰 wsc；跑完由 tickNet 看结果。
struct NetJob {
    volatile uint8_t state = 0;  // 0 空闲 1 正在跑 2 跑完了
    bool pair = false;           // true：不带密钥连 /pair
    int code = 0;                // 握手得到的 HTTP 状态码；0 表示没连上
    bool viaMdns = false;        // 地址是 mDNS 查到的
    char foundHost[20] = "";
    uint16_t foundPort = 0;
} job;
bool jobRunning() { return job.state == 1; }
bool wsHandshake(const char* host, uint16_t port, bool pair)
{
    wsc.setNoDelay(true);
    wsc.printf("GET %s HTTP/1.1\r\nHost: %s:%u\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               "Sec-WebSocket-Key: c3RhY2tjaGFuLWFnZW50MA==\r\nSec-WebSocket-Version: 13\r\n",
               pair ? "/pair" : "/", host, port);
    if (!pair) wsc.printf("X-StackChan-Key: %s\r\n", wcfg.key);
    wsc.print("\r\n");
    char head[16] = "";
    int n = 0, tail = 0;
    uint32_t t0 = millis();
    while (millis() - t0 < 1500 && tail < 4) {
        if (!wsc.available()) {
            delay(2);
            continue;
        }
        char c = wsc.read();
        if (n < 15) head[n++] = c;
        tail = (c == '\r' || c == '\n') ? tail + 1 : 0;
    }
    job.code = !strncmp(head, "HTTP/1.", 7) && n >= 12 ? atoi(head + 9) : 0;
    if (job.code != 101 || tail < 4) {
        if (job.code == 101) job.code = 0;
        wsc.stop();
        return false;
    }
    return true;
}
void netJobTask(void*)
{
    IPAddress ip;
    bool ok = false;
    job.code = 0, job.viaMdns = false;
    if (wcfg.host[0]) {  // 先试存着的地址
        if (!ip.fromString(wcfg.host)) {
            String h = wcfg.host;
            if (h.endsWith(".local")) {
                h.remove(h.length() - 6);
                ip = MDNS.queryHost(h, 1200);
            } else
                WiFi.hostByName(wcfg.host, ip);
        }
        ok = ip != IPAddress() && wsc.connect(ip, wcfg.port, 1500);
        if (ok) wsHandshake(wcfg.host, wcfg.port, job.pair);
    }
    if (!ok) {  // 没有地址，或地址连不上（电脑的 IP 变了）：用 mDNS 找 bridge 广播的服务
        int n = MDNS.queryService("stackchan-agent", "tcp");
        for (int i = 0; i < n && !ok; i++) {
            ip = MDNS.address(i);
            uint16_t port = MDNS.port(i);
            if (ip == IPAddress() || !port || !wsc.connect(ip, port, 1500)) continue;
            ok = true, job.viaMdns = true, job.foundPort = port;
            cp(job.foundHost, sizeof(job.foundHost), ip.toString().c_str());
            wsHandshake(job.foundHost, port, job.pair);
        }
    }
    job.state = 2;
    vTaskDelete(nullptr);
}
void startNetJob(bool pair)
{
    job.pair = pair, job.state = 1, jobAbort = false;
    if (xTaskCreate(netJobTask, "netjob", 6144, nullptr, 1, nullptr) != pdPASS) job.state = 0;
}
// /pair 上收到的消息：只认 {"t":"pair","ok":…}
void onPairLine(const char* line)
{
    JsonDocument d;
    if (deserializeJson(d, line) || strcmp(d["t"] | "", "pair")) return;
    const char* key = d["key"] | "";
    bool ok = (d["ok"] | false) && key[0] && strlen(key) < sizeof(wcfg.key);
    wsc.stop();
    pairUp = false;
    pairCode[0] = 0;
    uiDirty = true;
    if (ok) {
        cp(wcfg.key, sizeof(wcfg.key), key);
        prefs.putString("wkey", wcfg.key);
        keyBad = false, pcState = PC_SEARCH;
        wsNextTry = millis() + 300;
        showBanner("配对成功", 3000, 1);
    } else
        pcState = PC_REJECTED, pairStopped = true;
}
void netJobDone()
{
    job.state = 0;
    uiDirty = true;
    if (jobAbort || usbActive() || WiFi.status() != WL_CONNECTED) {
        wsc.stop();
        return;
    }
    if (job.code == 101 && job.viaMdns) {  // 记下新地址，下次直接连
        cp(wcfg.host, sizeof(wcfg.host), job.foundHost);
        wcfg.port = job.foundPort;
        prefs.putString("whost", wcfg.host), prefs.putUShort("wport", wcfg.port);
    }
    if (!job.pair) {
        if (job.code == 101) {
            wsUp = true, pcState = PC_IDLE;
            sendHello();
        } else if (job.code == 401)
            keyBad = true, wsNextTry = millis() + 1000;  // 密钥不对：改走配对
        else
            pcState = PC_SEARCH;
        return;
    }
    if (job.code == 101) {  // 连上 /pair：马上报配对码（bridge 只等 10 秒），屏幕上显示出来等电脑确认
        snprintf(pairCode, sizeof(pairCode), "%04u", (unsigned)(esp_random() % 10000));
        pairUp = true, pcState = PC_PAIRING;
        pairDeadline = millis() + 125000;
        char buf[96];
        int n = snprintf(buf, sizeof(buf), "{\"t\":\"pair\",\"code\":\"%s\",\"name\":\"stackchan\",\"fw\":\"" FW_VERSION "\"}", pairCode);
        wsSendFrame(1, buf, n);
        if (askCount == 0) view = V_SETTINGS, wifiPage = WP_STATUS, lastTouchMs = millis();
    } else if (job.code == 403)  // bridge 只监听本机
        pcState = PC_LOCALONLY, wsNextTry = millis() + 60000;
    else if (job.code == 409 || job.code == 429)  // 已有别的请求在等，或太频繁：等一会儿
        pcState = PC_BUSY, wsNextTry = millis() + 45000;
    else
        pcState = PC_SEARCH;
}
void wsPoll()
{
    static uint8_t rx[4096];
    static int have = 0;
    static char line[1300];
    if ((!wsUp && !pairUp) || jobRunning()) {
        have = 0;
        return;
    }
    int avail = wsc.available();
    if (avail > 0) have += wsc.read(rx + have, min(avail, (int)sizeof(rx) - have));
    int pos = 0;
    while (have - pos >= 2) {
        int op = rx[pos] & 0x0F, len = rx[pos + 1] & 0x7F, h = 2;
        if (len == 126) {
            if (have - pos < 4) break;
            len = rx[pos + 2] << 8 | rx[pos + 3];
            h = 4;
        } else if (len == 127 || (rx[pos + 1] & 0x80)) {  // 不支持超长帧；服务端帧不应带掩码
            wsc.stop(), wsUp = pairUp = false, have = 0;
            return;
        }
        if (h + len > (int)sizeof(rx)) {
            wsc.stop(), wsUp = pairUp = false, have = 0;
            return;
        }
        if (have - pos < h + len) break;
        uint8_t* pl = rx + pos + h;
        if (op == 0x1 || op == 0x0) {
            int n = min(len, (int)sizeof(line) - 1);
            memcpy(line, pl, n);
            while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) n--;
            line[n] = 0;
            if (pairUp) {
                if (n > 0 && len < (int)sizeof(line)) onPairLine(line);
                if (!pairUp) {
                    have = 0;
                    return;
                }
            } else {
                lineFromUsb = false;
                if (n > 0 && len < (int)sizeof(line)) onLine(line, n);
            }
        } else if (op == 0x9)
            wsSendFrame(0xA, (const char*)pl, min(len, 125));
        else if (op == 0x8) {
            wsc.stop(), wsUp = pairUp = false, have = 0;
            return;
        }
        pos += h + len;
    }
    if (pos > 0) memmove(rx, rx + pos, have - pos), have -= pos;
}
void tickNet()
{
    tickScan();
    if (job.state == 2) netJobDone();
    if (!wcfg.ssid[0]) return;
    static bool wasUp = false;
    bool up = WiFi.status() == WL_CONNECTED;
    if (!up && scanState != 1 && millis() - wifiLastBegin > 30000) {
        wifiLastBegin = millis();
        WiFi.begin(wcfg.ssid, wcfg.pass);
    }
    if (up != wasUp) {
        wasUp = up;
        if (up) MDNS.begin("stackchan"), wifiFailReason = 0;
        sendWifiState(up ? "up" : "down");
        uiDirty = true;
    }
    if ((wsUp || pairUp) && !jobRunning() && (!wsc.connected() || !up || usbActive())) {
        if (pairUp && !usbActive()) pcState = PC_TIMEOUT, pairStopped = true;  // 还没等到答复连接就断了
        wsc.stop();
        wsUp = pairUp = false;
        uiDirty = true;
    }
    if (pairUp && (int32_t)(millis() - pairDeadline) > 0) {  // 两分钟没人确认
        wsc.stop();
        pairUp = false, pcState = PC_TIMEOUT, pairStopped = true;
        uiDirty = true;
    }
    if (up && !wsUp && !pairUp && job.state == 0 && !usbActive() && voice == VS_IDLE && (int32_t)(millis() - wsNextTry) > 0) {
        bool needPair = !wcfg.key[0] || keyBad;
        if (!needPair || !pairStopped) {
            // /pair 每个来源每分钟只许连 3 次（被拒的也算），所以配对隔 35 秒以上才重试
            wsNextTry = millis() + (needPair ? 35000 : 8000);
            if (pcState == PC_IDLE) pcState = PC_SEARCH;
            if (everUsb) {  // 诊断：USB 用过之后为什么又去连 Wi-Fi
                usbDiag.jobs++, usbDiag.jobAtMs = millis();
                usbDiag.jobRxAge = (int32_t)(millis() - lastUsbRxMs);
                usbDiag.jobGoneMs = usbGoneFlag ? (int32_t)(millis() - usbGoneSince) : -1;
                usbDiag.jobPlug = Serial.isPlugged();
            }
            startNetJob(needPair);
        }
    }
    wsPoll();
}
// 接近传感器（CoreS3 屏幕上方的 LTR-553，内部 I2C 0x23）：有人靠近时把屏幕点亮。
void tickProx()
{
    static uint32_t last = 0;
    static bool inited = false;
    static int base = -1;
    if (millis() - last < 200) return;
    last = millis();
    if (!inited) {
        inited = true;
        M5.In_I2C.writeRegister8(0x23, 0x81, 0x03, 400000);  // PS 开启
        return;
    }
    uint8_t b[2] = {0, 0};
    if (!M5.In_I2C.readRegister(0x23, 0x8D, b, 2, 400000)) {
        proxRaw = -1;
        return;
    }
    proxRaw = b[0] | (b[1] & 0x07) << 8;
    if (base < 0 || proxRaw < base) base = proxRaw;
    else if (proxRaw > base) base += (proxRaw - base > 4) ? 0 : 1;  // 基线只缓慢上移，跟住环境变化
    if (proxRaw > base + 60) lastNearMs = millis();
}

// ---------------------------------------------------------------- 绘制 ----
// 视觉语言：
//   底色深蓝黑，内容放在圆角卡片上；Claude 用暖橙、Codex 用青蓝作身份色；
//   绿 / 黄 / 红只表示额度和状态（<60% 绿，60–85% 黄，>85% 红），蓝表示"等你"。
//   字体：中文 efont 14 / 16 / 16 粗 / 24；数字和英文品牌名用 FreeSans Bold。
//   形状尽量用带抗锯齿的 fillSmooth* / drawWideLine。
using lgfx::IFont;
constexpr uint16_t rgb(int r, int g, int b) { return (uint16_t)(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)); }
constexpr uint16_t C_BG = rgb(17, 19, 28), C_CARD = rgb(33, 37, 51), C_CARD2 = rgb(25, 28, 40), C_LINE = rgb(58, 65, 85),
                   C_TRACK = rgb(52, 58, 77), C_FG = rgb(244, 246, 250), C_SUB = rgb(172, 181, 198), C_DIM = rgb(132, 142, 162),
                   C_OK = rgb(88, 206, 144), C_WARN = rgb(250, 192, 72), C_BAD = rgb(255, 112, 104), C_INFO = rgb(110, 180, 255),
                   C_CLAUDE = rgb(240, 138, 93), C_CODEX = rgb(86, 204, 242), C_EYE = rgb(255, 248, 236),
                   C_BLUSH = rgb(255, 122, 142);
const IFont* const F_CN = &fonts::efontCN_16;       // 正文
const IFont* const F_B = &fonts::efontCN_16_b;      // 标题、按钮
const IFont* const F_S = &fonts::efontCN_14;        // 说明小字
const IFont* const F_L = &fonts::efontCN_24;        // 大字
const IFont* const F_N9 = &fonts::FreeSansBold9pt7b;
const IFont* const F_N12 = &fonts::FreeSansBold12pt7b;
const IFont* const F_N18 = &fonts::FreeSansBold18pt7b;
const IFont* const F_N24 = &fonts::FreeSansBold24pt7b;

// 两个 RGB565 颜色按 k/16 混合
constexpr uint16_t mix(uint16_t a, uint16_t b, int k)
{
    return (uint16_t)((((a >> 11) * (16 - k) + (b >> 11) * k) / 16) << 11 | ((((a >> 5) & 63) * (16 - k) + ((b >> 5) & 63) * k) / 16) << 5 |
                      (((a & 31) * (16 - k) + (b & 31) * k) / 16));
}
uint16_t pctColor(int p, bool stale = false)
{
    if (stale) return C_DIM;
    return p > 85 ? C_BAD : p >= 60 ? C_WARN : C_OK;
}
uint16_t srcColor(int si) { return si ? C_CODEX : C_CLAUDE; }
int utf8Len(unsigned char c) { return c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 1; }
// 取下一个字符（防止被截断的多字节字符读过头），返回字节数
int nextChar(const char* s, char* buf)
{
    int l = utf8Len((unsigned char)*s), k = 0;
    while (k < l && s[k]) buf[k] = s[k], k++;
    buf[k] = 0;
    return k;
}
void txt(const char* s, int x, int y, const IFont* f, uint16_t c, lgfx::textdatum_t d = middle_left)
{
    cv.setFont(f);
    cv.setTextDatum(d);
    cv.setTextColor(c);
    cv.drawString(s, x, y);
}
int txtW(const char* s, const IFont* f) { return cv.textWidth(s, f); }
// 把 s 截到 w 像素以内，超出时末尾加 …
const char* fit(const char* s, int w, const IFont* f)
{
    static char out[2][132];
    static int k = 0;
    if (txtW(s, f) <= w) return s;
    char* o = out[k ^= 1];
    int acc = txtW("…", f);
    size_t n = 0;
    char b[8];
    while (*s) {
        int l = nextChar(s, b), cw = txtW(b, f);
        if (acc + cw > w || n + l + 4 >= sizeof(out[0])) break;
        memcpy(o + n, s, l);
        n += l, acc += cw, s += l;
    }
    strcpy(o + n, "…");
    return o;
}
// 在给定宽度内自动换行绘制，最后一行放不下时以 … 结尾；返回用掉的行数
int drawWrapped(const char* s, int x, int y, int w, int maxLines, int lineH, const IFont* f, uint16_t c)
{
    cv.setFont(f);
    cv.setTextDatum(top_left);
    cv.setTextColor(c);
    int ew = cv.textWidth("…");
    char buf[8];
    int cx = x, line = 0;
    while (*s) {
        int l = nextChar(s, buf), cw = cv.textWidth(buf);
        bool last = line == maxLines - 1;
        if (cx + cw > x + w - (last && s[l] ? ew : 0) && cx > x) {
            if (last) {
                cv.drawString("…", cx, y + line * lineH);
                break;
            }
            cx = x, line++;
            continue;
        }
        cv.drawString(buf, cx, y + line * lineH);
        cx += cw;
        s += l;
    }
    return line + 1;
}
// 按词断行：尽量在空格、路径分隔符等位置换行，不把单词从中间切开（一行里找不到合适的断点才硬切）；末行放不下加 …
int drawWrappedWords(const char* s, int x, int y, int w, int maxLines, int lineH, const IFont* f, uint16_t c)
{
    cv.setFont(f);
    cv.setTextDatum(top_left);
    cv.setTextColor(c);
    int ew = cv.textWidth("…"), line = 0;
    char buf[8], out[160];
    for (; line < maxLines && *s; line++) {
        while (*s == ' ' || *s == '\n') s++;
        const char *end = s, *brk = nullptr;
        auto measure = [&](int limit) {
            const char* p = s;
            int cx = 0;
            brk = nullptr;
            while (*p && *p != '\n') {
                int l = nextChar(p, buf), cw = cv.textWidth(buf);
                if (cx + cw > limit) break;
                p += l, cx += cw;
                if (buf[0] == ' ' || strchr("/,;|&=:", buf[0]) || (uint8_t)buf[0] >= 0x80) brk = p;
                if (cx > limit * 45 / 100 && *p == '-' && p[1] == '-') brk = p;  // 在 --选项 前面断
            }
            end = p;
        };
        measure(w);
        bool more = *end != 0;
        if (more && line == maxLines - 1)
            measure(w - ew);
        else if (more && *end != '\n' && brk && brk - s > (end - s) * 45 / 100)
            end = brk;
        int n = min((int)(end - s), (int)sizeof(out) - 4);
        memcpy(out, s, n);
        out[n] = 0;
        if (more && line == maxLines - 1) strcat(out, "…");
        cv.drawString(out, x, y + line * lineH);
        s = end;
    }
    return line;
}
// 抗锯齿粗弧线。角度制，0 朝右，顺时针为正（屏幕坐标），hw 为半线宽
void arcStroke(float cx, float cy, float r, float a0, float a1, float hw, uint16_t c)
{
    int n = max(1, (int)ceilf(fabsf(a1 - a0) / (r > 30 ? 6.0f : 12.0f)));
    float pa = a0 * DEG_TO_RAD;
    int px = lroundf(cx + cosf(pa) * r), py = lroundf(cy + sinf(pa) * r);
    for (int i = 1; i <= n; i++) {
        float a = (a0 + (a1 - a0) * i / n) * DEG_TO_RAD;
        int x = lroundf(cx + cosf(a) * r), y = lroundf(cy + sinf(a) * r);
        cv.drawWideLine(px, py, x, y, hw, c);
        px = x, py = y;
    }
}
void fmtLeft(uint32_t reset, char* out, size_t n)
{
    uint32_t now = nowEpoch();
    if (!reset || !now) {
        snprintf(out, n, "--");
        return;
    }
    if (reset <= now) {
        snprintf(out, n, "即将重置");
        return;
    }
    uint32_t s = reset - now;
    if (s >= 86400)
        snprintf(out, n, "%lud%luh", (unsigned long)(s / 86400), (unsigned long)(s % 86400 / 3600));
    else if (s >= 3600)
        snprintf(out, n, "%luh%02lum", (unsigned long)(s / 3600), (unsigned long)(s % 3600 / 60));
    else
        snprintf(out, n, "%lum", (unsigned long)(s / 60 + 1));
}
const char* stateLabel(const char* st)
{
    if (!strcmp(st, "working")) return "工作中";
    if (!strcmp(st, "waiting")) return "等你";
    if (!strcmp(st, "asking")) return "待授权";
    return "空闲";
}
uint16_t stateColor(const char* st)
{
    if (!strcmp(st, "working")) return C_OK;
    if (!strcmp(st, "waiting")) return C_INFO;
    if (!strcmp(st, "asking")) return C_WARN;
    return C_DIM;
}
const char* srcState(int si)
{
    const char* best = "idle";
    int rank = 0;
    for (auto& s : sessions) {
        if (!s.used || srcIndex(s.src) != si) continue;
        int r = !strcmp(s.state, "asking") ? 3 : !strcmp(s.state, "waiting") ? 2 : !strcmp(s.state, "working") ? 1 : 0;
        if (r > rank) {
            rank = r;
            best = s.state;
        }
    }
    return best;
}

Mood currentMood()
{
    if (dbgMood >= 0) return (Mood)dbgMood;
    if (voice == VS_LISTEN) return M_LISTEN;
    if (voice == VS_THINK) return M_THINK;
    if (voice == VS_SPEAK) return M_SPEAK;
    if (!online()) return M_SLEEP;
    if (millis() < happyUntil) return M_HAPPY;
    if (inputId[0]) return M_WAIT;
    int top = 0;
    for (auto& q : quota)
        for (int i = 0; i < q.n; i++)
            if (!q.stale) top = max(top, q.win[i].pct);
    if (top >= 100) return M_DIZZY;
    bool working = false, waiting = false;
    for (auto& s : sessions) {
        if (!s.used) continue;
        working |= !strcmp(s.state, "working");
        waiting |= !strcmp(s.state, "waiting");
    }
    if (waiting) return M_WAIT;
    if (top > 85) return M_SWEAT;
    if (working) return M_WORK;
    return M_IDLE;
}

struct Rect {
    int x, y, w, h;
    bool hit(int px, int py) const { return px >= x && px < x + w && py >= y && py < y + h; }
};

// ---- 小部件 ----
// 来源图标：Claude 和 Codex 各自的官方图标（icons.h，由 tools/gen_icons.py 从本机应用里取出），与背景做透明度混合。
// size 取不超过它的最大一档（16 / 20 / 24 / 40）
void drawIcon(int cx, int cy, int si, int size)
{
    const IconBmp* set = si ? ICON_CODEX : ICON_CLAUDE;
    const IconBmp* ic = &set[0];
    for (int i = 0; i < ICON_SIZES; i++)
        if (set[i].size <= size) ic = &set[i];
    uint16_t* buf = (uint16_t*)cv.getBuffer();  // 16 位画布按大端存
    int n = ic->size, x0 = cx - n / 2, y0 = cy - n / 2;
    for (int y = 0; y < n; y++) {
        int py = y0 + y;
        if (py < 0 || py >= 240) continue;
        for (int x = 0; x < n; x++) {
            int px = x0 + x, a = ic->a[y * n + x];
            if (!a || px < 0 || px >= 320) continue;
            uint16_t* d = buf + py * 320 + px;
            uint16_t c = ic->rgb[y * n + x];
            if (a < 255) {
                uint16_t b = __builtin_bswap16(*d);
                int r = ((c >> 11) * a + (b >> 11) * (255 - a)) / 255, g = (((c >> 5) & 63) * a + ((b >> 5) & 63) * (255 - a)) / 255,
                    bl = ((c & 31) * a + (b & 31) * (255 - a)) / 255;
                c = (uint16_t)(r << 11 | g << 5 | bl);
            }
            *d = __builtin_bswap16(c);
        }
    }
}
void drawBadge(int cx, int cy, int si, int r) { drawIcon(cx, cy, si, r <= 8 ? 16 : r <= 10 ? 20 : r * 2); }
void drawBar(int x, int y, int w, int h, int pct, bool stale)
{
    cv.fillSmoothRoundRect(x, y, w, h, h / 2, C_TRACK);
    int f = constrain(pct, 0, 100) * w / 100;
    if (pct > 0) cv.fillSmoothRoundRect(x, y, max(f, h), h, h / 2, pctColor(pct, stale));
}
// 状态：色点 + 文字，右对齐在 xr；工作中时色点带一圈光环
void drawStateTag(int xr, int cy, const char* st)
{
    uint16_t c = stateColor(st);
    const char* l = stateLabel(st);
    txt(l, xr, cy, F_S, c, middle_right);
    int dx = xr - txtW(l, F_S) - 9;
    if (!strcmp(st, "working")) {
        cv.fillSmoothCircle(dx, cy, 5, mix(C_CARD, c, 6));
    }
    cv.fillSmoothCircle(dx, cy, 3, c);
}
void iconCheck(int cx, int cy, uint16_t c, float hw = 1.3f)
{
    cv.drawWideLine(cx - 5, cy, cx - 2, cy + 3, hw, c);
    cv.drawWideLine(cx - 2, cy + 3, cx + 5, cy - 4, hw, c);
}
void iconLock(int cx, int cy, uint16_t c)
{
    arcStroke(cx, cy - 3, 5, 180, 360, 1.3f, c);
    cv.fillSmoothRoundRect(cx - 8, cy - 2, 17, 12, 3, c);
}
void iconBang(int cx, int cy, uint16_t c)
{
    cv.drawWideLine(cx, cy - 5, cx, cy + 1, 1.3f, c);
    cv.fillSmoothCircle(cx, cy + 5, 1, c);
}
void iconBattery(int x, int cy, int pct)
{
    int pw = powerState();  // 插着电：绿色，中间画闪电；充满时填满
    uint16_t c = pw ? C_OK : pct < 20 ? C_BAD : C_SUB;
    cv.drawRoundRect(x, cy - 6, 21, 12, 3, pw ? C_OK : C_DIM);
    cv.fillRect(x + 21, cy - 2, 2, 4, pw ? C_OK : C_DIM);
    int w = (pw == 2 ? 100 : constrain(pct, 0, 100)) * 17 / 100;
    if (w > 0) cv.fillRoundRect(x + 2, cy - 4, max(w, 2), 8, 1, c);
    if (pw) {  // 闪电：先画一圈深色描边，再画白色
        int mx = x + 10;
        for (int o = 1; o >= 0; o--) {
            uint16_t k = o ? C_BG : (uint16_t)0xFFFF;
            cv.fillTriangle(mx + 2, cy - 5 - o, mx - 3 - o, cy + 1, mx + 1, cy + 1, k);
            cv.fillTriangle(mx - 2, cy + 5 + o, mx + 3 + o, cy - 1, mx - 1, cy - 1, k);
        }
    }
}
// 页面中部的空状态：图标圆 + 一句话 + 一行说明。kind：0 打盹 1 断线 2 需登录 3 等数据
void drawEmpty(int cx, int cy, int kind, const char* title, const char* sub)
{
    cv.fillSmoothCircle(cx, cy - 26, 22, C_CARD);
    uint16_t c = kind == 2 ? C_WARN : C_SUB;
    int iy = cy - 26;
    if (kind == 0) {  // 打盹的小脸
        arcStroke(cx - 9, iy - 3, 5, 20, 160, 1.2f, c);
        arcStroke(cx + 9, iy - 3, 5, 20, 160, 1.2f, c);
        cv.fillSmoothCircle(cx, iy + 9, 2, c);
    } else if (kind == 1) {  // 断开的链条
        cv.drawWideLine(cx - 11, iy + 6, cx - 4, iy - 1, 2.2f, c);
        cv.drawWideLine(cx + 4, iy + 1, cx + 11, iy - 6, 2.2f, c);
        cv.drawWideLine(cx - 3, iy - 10, cx - 1, iy - 6, 0.8f, C_DIM);
        cv.drawWideLine(cx + 3, iy + 10, cx + 1, iy + 6, 0.8f, C_DIM);
    } else if (kind == 2)
        iconLock(cx, iy - 1, c);
    else {  // 三个跳动的点
        for (int i = 0; i < 3; i++) {
            int k = (millis() / 300) % 3 == (uint32_t)i;
            cv.fillSmoothCircle(cx - 9 + i * 9, iy - (k ? 3 : 0), 2, k ? C_FG : C_DIM);
        }
    }
    txt(title, cx, cy + 12, F_B, kind == 2 ? C_WARN : C_SUB, middle_center);
    if (sub) txt(sub, cx, cy + 34, F_S, C_DIM, middle_center);
}

void drawStatusBar()
{
    const int cy = 226;
    for (int si = 0; si < 2; si++) {
        auto& q = quota[si];
        int x = 6 + si * 136;
        drawBadge(x + 8, cy, si, 8);
        if (!q.have || q.n == 0) {
            bool auth = q.have && q.auth;
            txt(!q.have ? "--" : auth ? "需登录" : "无数据", x + 22, cy, F_S, auth ? C_WARN : C_DIM);
            continue;
        }
        int p = q.win[0].pct;
        char b[12], left[20];
        snprintf(b, sizeof(b), "%d%%", p);
        txt(b, x + 21, cy + 1, F_N9, pctColor(p, q.stale));
        int bx = x + 21 + txtW(b, F_N9) + 6;
        drawBar(bx, cy - 3, 24, 6, p, q.stale);
        fmtLeft(q.win[0].reset, left, sizeof(left));
        if ((unsigned char)left[0] >= 0x80) snprintf(left, sizeof(left), "<1m");
        if (strcmp(left, "--")) txt(left, bx + 28, cy, F_S, C_DIM);
    }
    // 连接：USB 绿点、Wi-Fi 蓝点、离线灰点
    cv.fillSmoothCircle(283, cy, 2, !online() ? C_LINE : wsUp && !usbActive() ? C_INFO : C_OK);
    iconBattery(291, cy, batteryPct());
}

// ---- 局部刷新 ----
// 画布在 PSRAM 里，整屏清空约 14 毫秒、整屏推送约 32 毫秒。所以平时只重画并推送变化的小块：
// 脸上是两只眼睛、嘴和小道具；授权卡片上是倒计时条和"允许"按钮；其余页面没有事件就不动。
struct Box {
    int16_t x, y, w, h;
};
void boxClear(const Box& b) { cv.fillRect(b.x, b.y, b.w, b.h, C_BG); }
void boxPush(const Box& b)
{
    M5.Display.setClipRect(b.x, b.y, b.w, b.h);
    cv.pushSprite(0, 0);
    M5.Display.clearClipRect();
}
bool bannerOn() { return millis() < bannerUntil; }
void drawBanner();

// ---- 脸 ----
// 一团会呼吸的小身体加两只眼睛，做法照 AwA.Bloub（MIT，见 THIRD_PARTY_NOTICES.md）：
// bloub_anim.h 算出这一帧的姿态，这里把预先算好的极坐标轮廓套上"挤压 / 缩放 / 转动 / 位移"画出来。
struct FaceAnim {
    float R = 68, cy = 118, level = 0, mouth = 0;
    int last = -1;
    double nextIdle = 8;
    int16_t bx = 0, by = 0, bw = 0, bh = 0;  // 上一帧身体占的区域
} fa;
struct FaceGeom {
    Mood m;
    uint32_t t;
    int lift, clipB;
    int si = 0, clipT = 31;  // 画哪一家的形象；上边界
    bool mini = false;       // 授权卡片上探头的小号形象
    float cx, cy, R;
    float sx, sy, cs, sn, ox, oy;  // 身体的变换
    bloub::Pose p;
    Box body;
    float px[BLOB_N], py[BLOB_N];
};
int32_t dbgFaceMs = -1;  // 调试：>=0 时脸的时钟停在这一刻（毫秒），用来逐帧截屏
double faceNow() { return (dbgFaceMs >= 0 ? (uint32_t)dbgFaceMs : millis()) / 1000.0; }
const char* faceCaption() { return voice != VS_IDLE && voiceText[0] ? voiceText : inputId[0] ? inputBody : nullptr; }
const float* faceShape(int si) { return si ? BLOB_CLOUD : BLOB_OCTOPUS; }
// Bloub 里各轮廓的"脸的位置、视线能走多远"：{faceY, travelX, travelY}
const float* faceTravel(int si)
{
    static const float TV_OCTO[3] = {-0.06f, 0.61f, 0.62f}, TV_CLOUD[3] = {0.0f, 0.67f, 0.61f};
    return si ? TV_CLOUD : TV_OCTO;
}
void facePlay(int action, int dir = 1) { fe.play((bloub::Action)action, faceNow(), dir); }
void faceXf(const FaceGeom& g, float lx, float ly, float& x, float& y)
{
    float x1 = lx * g.sx, y1 = ly * g.sy;
    x = g.ox + (x1 * g.cs - y1 * g.sn) * g.R;
    y = g.oy + (x1 * g.sn + y1 * g.cs) * g.R;
}
// 这一帧的姿态和身体轮廓
void faceGeom(FaceGeom& g, Mood m, bool hasCap)
{
    using namespace bloub;
    double now = faceNow();
    g.m = m;
    g.t = (uint32_t)(now * 1000.0);
    g.lift = hasCap ? 18 : 0;
    g.clipB = hasCap ? 163 : 211;
    static const State ST[] = {S_IDLE, S_WORK, S_IDLE, S_IDLE, S_DIZZY, S_SLEEP, S_IDLE, S_LISTEN, S_THINK, S_SPEAK};
    static const Expr EX[] = {E_NATURAL, E_FOCUS, E_CURIOUS, E_CONCERN, E_UNSURE, E_DROWSY, E_SMILE, E_NATURAL, E_NATURAL, E_NATURAL};
    fe.set(ST[m], EX[m], now);
    if ((int)m != fa.last) {  // 心情变了：配一个一次性动作
        if (fa.last == M_SLEEP) facePlay(A_STRETCH);
        else if (m == M_HAPPY) facePlay(A_HOP);
        else if (m == M_DIZZY || m == M_SWEAT) facePlay(A_STARTLE);
        else if (m == M_WAIT) facePlay(A_TILT);
        else if (m == M_LISTEN) facePlay(A_NOD);
        fa.last = m;
        fa.nextIdle = now + 5 + random(6);
    }
    if (m == M_IDLE && dbgFaceMs < 0 && now >= fa.nextIdle && !fe.acting(now)) {  // 闲着的时候偶尔东张西望
        int k = random(10);
        facePlay(k < 5 ? A_GLANCE : k < 7 ? A_WINK : k < 9 ? A_TILT : A_PEEK, random(2) ? 1 : -1);
        fa.nextIdle = now + 7 + random(9);
    }
    float lv = min(1.0f, voiceLevel / 9000.0f);
    fa.level += (lv - fa.level) * 0.5f;
    g.p = fe.sample(now, fa.level);
    fa.mouth += (g.p.mouth - fa.mouth) * 0.6f;
    // 有字幕时缩小一点、往上让
    float tr = hasCap ? 46 : 68, tcy = hasCap ? 94 : 118;
    fa.R += (tr - fa.R) * 0.35f;
    fa.cy += (tcy - fa.cy) * 0.35f;
    g.R = fa.R, g.cx = 160, g.cy = fa.cy;
    const Stance& st = g.p.st;
    g.sx = st.scale * (1.0f + st.squash), g.sy = st.scale / (1.0f + st.squash);
    float a = st.turn * 0.0174533f;
    g.cs = cosf(a), g.sn = sinf(a);
    g.si = voiceTarget, g.clipT = 31, g.mini = false;
    const float* shape = faceShape(g.si);
    static float ucos[BLOB_N], usin[BLOB_N];
    if (ucos[0] == 0)
        for (int i = 0; i < BLOB_N; i++) ucos[i] = cosf(i * 6.2831853f / BLOB_N), usin[i] = sinf(i * 6.2831853f / BLOB_N);
    float bottom = 0;
    for (int i = 0; i < BLOB_N; i++) bottom = max(bottom, shape[i] * usin[i]);
    g.ox = g.cx + st.x * g.R;
    g.oy = g.cy + (st.y + st.ground * bottom * (1.0f - g.sy)) * g.R;  // 贴地：被压扁时脚不离地
    float x0 = 999, y0 = 999, x1 = -999, y1 = -999;
    for (int i = 0; i < BLOB_N; i++) {
        faceXf(g, shape[i] * ucos[i], shape[i] * usin[i], g.px[i], g.py[i]);
        x0 = min(x0, g.px[i]), x1 = max(x1, g.px[i]), y0 = min(y0, g.py[i]), y1 = max(y1, g.py[i]);
    }
    int l = max(0, (int)x0 - 3), r = min(320, (int)x1 + 4), tp = max(31, (int)y0 - 3), bt = min(g.clipB, (int)y1 + 4);
    g.body = {(int16_t)l, (int16_t)tp, (int16_t)max(0, r - l), (int16_t)max(0, bt - tp)};
}
uint16_t faceColor(Mood m)
{
    uint16_t c = srcColor(voiceTarget);
    return m == M_SLEEP ? mix(C_BG, c, 8) : c;
}
// 身体：自己按扫描线填多边形。每行取 2 条子扫描线；先按"边"把交点分到各条子扫描线上，
// 行内用差分数组累加覆盖率，边缘和背景色混合（抗锯齿）。直接写画布缓冲区（16 位色按大端存）。
// 实测比"三角扇 + 描边"快得多（那样一帧要 20 多毫秒）。
void drawBlobBody(const FaceGeom& g, uint16_t col)
{
    static const int MAXS = 400, MAXX = 8;
    static float xs[MAXS][MAXX];
    static uint8_t cnt[MAXS];
    static int16_t diff[322], part[322];
    int x0 = g.body.x, w = g.body.w, y0 = g.body.y, h = g.body.h, S = h * 2;
    if (w <= 0 || h <= 0 || S > MAXS) return;
    memset(cnt, 0, S);
    for (int i = 0; i < BLOB_N; i++) {
        int j = i + 1 == BLOB_N ? 0 : i + 1;
        float xa = g.px[i], ya = g.py[i], xb = g.px[j], yb = g.py[j];
        if (ya > yb) std::swap(xa, xb), std::swap(ya, yb);
        if (yb - ya < 1e-4f) continue;
        int s0 = max(0, (int)ceilf((ya - y0) * 2.0f - 0.5f)), s1 = min(S, (int)ceilf((yb - y0) * 2.0f - 0.5f));
        if (s0 >= s1) continue;
        float slope = (xb - xa) / (yb - ya) * 0.5f, x = xa + (y0 + (s0 + 0.5f) * 0.5f - ya) * slope * 2.0f;
        for (int k = s0; k < s1; k++, x += slope)
            if (cnt[k] < MAXX) xs[k][cnt[k]++] = x;
    }
    uint16_t* buf = (uint16_t*)cv.getBuffer();
    const uint16_t solid = __builtin_bswap16(col);
    uint16_t shade[17];
    for (int k = 0; k <= 16; k++) shade[k] = __builtin_bswap16(mix(C_BG, col, k));
    const float fl = x0, fr = x0 + w;
    for (int r = 0; r < h; r++) {
        memset(diff, 0, (w + 2) * sizeof(int16_t));
        memset(part, 0, (w + 2) * sizeof(int16_t));
        for (int k = r * 2; k < r * 2 + 2; k++) {
            float* q = xs[k];
            int n = cnt[k];
            for (int a = 1; a < n; a++) {  // 交点很少，插入排序
                float v = q[a];
                int c = a;
                while (c > 0 && q[c - 1] > v) q[c] = q[c - 1], c--;
                q[c] = v;
            }
            for (int a = 0; a + 1 < n; a += 2) {
                float xa = max(q[a], fl), xb = min(q[a + 1], fr);
                if (xb <= xa) continue;
                int ia = (int)ceilf(xa), ib = (int)xb;
                if (ib < ia) {  // 整段落在一个像素里
                    part[ib - x0] += (int16_t)((xb - xa) * 127);
                    continue;
                }
                if (ia > x0) part[ia - 1 - x0] += (int16_t)((ia - xa) * 127);
                diff[ia - x0] += 127, diff[ib - x0] -= 127;
                if (ib < x0 + w) part[ib - x0] += (int16_t)((xb - ib) * 127);
            }
        }
        uint16_t* row = buf + (y0 + r) * 320 + x0;
        int run = 0;
        for (int x = 0; x < w; x++) {
            run += diff[x];
            int c = run + part[x];
            if (c >= 246) row[x] = solid;
            else if (c > 7) row[x] = shade[(c * 16 + 127) / 254];
        }
    }
}
// 抗锯齿的胶囊（粗线）：逐像素算到线段的距离，和画布上已有的颜色混合。比库里的 drawWideLine 快很多。
void capsule(float x0, float y0, float x1, float y1, float r, uint16_t col)
{
    uint16_t* buf = (uint16_t*)cv.getBuffer();
    int32_t cx, cy, cw, ch;
    cv.getClipRect(&cx, &cy, &cw, &ch);
    int l = max((int)cx, (int)floorf(min(x0, x1) - r - 1)), rr = min((int)(cx + cw) - 1, (int)ceilf(max(x0, x1) + r + 1));
    int t = max((int)cy, (int)floorf(min(y0, y1) - r - 1)), b = min((int)(cy + ch) - 1, (int)ceilf(max(y0, y1) + r + 1));
    float dx = x1 - x0, dy = y1 - y0, len2 = dx * dx + dy * dy, inv = len2 > 0.01f ? 1.0f / len2 : 0.0f;
    float rin = (r - 0.5f) * (r - 0.5f), rout = (r + 0.5f) * (r + 0.5f);
    const uint16_t solid = __builtin_bswap16(col);
    for (int y = t; y <= b; y++) {
        uint16_t* row = buf + y * 320;
        for (int x = l; x <= rr; x++) {
            float px = x + 0.5f - x0, py = y + 0.5f - y0;
            float u = (px * dx + py * dy) * inv;
            u = u < 0 ? 0 : u > 1 ? 1 : u;
            float ex = px - u * dx, ey = py - u * dy, d2 = ex * ex + ey * ey;
            if (d2 >= rout) continue;
            if (d2 <= rin && r >= 0.5f)
                row[x] = solid;
            else {
                int k = (int)((r + 0.5f - sqrtf(d2)) * 16.0f);
                if (k > 0) row[x] = __builtin_bswap16(mix(__builtin_bswap16(row[x]), col, min(k, 16)));
            }
        }
    }
}
// 一只眼睛：胶囊形。高比宽大就是竖着的，反过来是横着的；bend 让横着的眼睛拱起来（笑眼）
void drawBlobEye(const FaceGeom& g, const bloub::Eye& e, float lx, float ly, float extraTilt, uint16_t col)
{
    float x, y;
    faceXf(g, lx, ly, x, y);
    float s = g.R * g.p.st.scale;
    bool tall = e.h >= e.w;
    float rad = max(1.6f, (tall ? e.w : e.h) * s * 0.5f), half = fabsf(e.h - e.w) * s * 0.5f;
    float a = (e.tilt + extraTilt + (tall ? 90.0f : 0.0f)) * 0.0174533f, dx = cosf(a), dy = sinf(a);
    float bend = tall ? 0.0f : e.bend * s;
    if (fabsf(bend) < 0.8f) {
        capsule(x - dx * half, y - dy * half, x + dx * half, y + dy * half, rad, col);
        return;
    }
    float qx = 0, qy = 0;
    for (int i = 0; i <= 6; i++) {  // 拱起来的眼睛：沿抛物线分 6 段
        float u = i / 3.0f - 1.0f, along = u * half, up = bend * (u * u - 0.45f);
        float nx = x + dx * along - dy * up, ny = y + dy * along + dx * up;
        if (i) capsule(qx, qy, nx, ny, rad, col);
        qx = nx, qy = ny;
    }
}
bool moodHasCheeks(Mood m) { return m == M_IDLE || m == M_HAPPY || m == M_LISTEN || m == M_SPEAK; }
void drawBlob(const FaceGeom& g)
{
    const bloub::Pose& p = g.p;
    uint16_t col = g.mini ? srcColor(g.si) : faceColor(g.m), ink = mix(col, rgb(9, 11, 17), g.m == M_SLEEP ? 10 : 15);
    cv.setClipRect(0, g.clipT, 320, g.clipB - g.clipT);
    uint32_t tb = micros();
    drawBlobBody(g, col);
    faceUs[4] = micros() - tb;
    const float* tv = faceTravel(g.si);
    float mx = sinf(p.gaze.yaw * 0.0174533f) * tv[1], my = tv[0] - sinf(p.gaze.pitch * 0.0174533f) * tv[2];
    float ra = p.gaze.roll * 0.0174533f, rc = cosf(ra), rs = sinf(ra), hg = p.gap * 0.5f;
    float extra = p.gaze.roll + p.st.turn;
    if (moodHasCheeks(g.m)) {  // 腮红
        uint16_t blush = mix(col, C_BLUSH, 9);
        for (int side : {-1, 1}) {
            float lx = side * (hg + 0.24f), ly = 0.2f, x, y;
            faceXf(g, mx * 0.8f + lx * rc - ly * rs, my + lx * rs + ly * rc, x, y);
            int w = lroundf(g.R * 0.22f), h = lroundf(g.R * 0.11f);
            cv.fillSmoothRoundRect(lroundf(x) - w / 2, lroundf(y) - h / 2, w, h, h / 2, blush);
        }
    }
    drawBlobEye(g, p.l, mx - hg * rc - p.l.dy * rs, my - hg * rs + p.l.dy * rc, extra, ink);
    drawBlobEye(g, p.r, mx + hg * rc - p.r.dy * rs, my + hg * rs + p.r.dy * rc, extra, ink);
    if (!g.mini && (fa.mouth > 0.03f || g.m == M_SPEAK)) {  // 说话时跟着音量开合的小嘴（Bloub 原版没有嘴）
        float x, y, ly = 0.36f;
        faceXf(g, mx * 0.9f - ly * rs, my + ly * rc, x, y);
        int w = lroundf(g.R * (0.2f - 0.04f * fa.mouth)), h = lroundf(g.R * (0.05f + 0.24f * fa.mouth));
        w = max(w, 5), h = max(h, 3);
        cv.fillSmoothRoundRect(lroundf(x) - w / 2, lroundf(y) - h / 2, w, h, min(w, h) / 2, ink);
    }
    cv.clearClipRect();
    faceUs[5] = micros() - tb - faceUs[4];
}
void drawStar(int x, int y, int r, uint16_t c)
{
    int q = max(1, r / 4);
    cv.fillTriangle(x - r, y, x + r, y, x, y - q, c);
    cv.fillTriangle(x - r, y, x + r, y, x, y + q, c);
    cv.fillTriangle(x, y - r, x, y + r, x - q, y, c);
    cv.fillTriangle(x, y - r, x, y + r, x - q, y, c);
}
// 小道具。位置要和 faceBoxes 里登记的区域对应
void drawFaceProp(const FaceGeom& g)
{
    uint32_t t = g.t;
    int cy = lroundf(g.cy), R = lroundf(g.R);
    switch (g.m) {
        case M_WORK: {  // 转圈
            float a = t * 0.36f;
            cv.fillArc(282, 46, 12, 8, 0, 360, mix(C_BG, C_OK, 4));
            arcStroke(282, 46, 10, a, a + 110, 2.0f, C_OK);
            break;
        }
        case M_WAIT:  // 气泡里三个跳动的点
            cv.fillSmoothRoundRect(252, 34, 52, 26, 13, C_INFO);
            cv.fillTriangle(262, 58, 274, 58, 260, 68, C_INFO);
            for (int i = 0; i < 3; i++) {
                int up = (t / 220) % 5 == (uint32_t)i ? 3 : 0;
                cv.fillSmoothCircle(266 + i * 12, 47 - up, 3, C_BG);
            }
            break;
        case M_SWEAT: {  // 汗滴顺着额角滑下来
            int k = t % 1500;
            int x = 160 + R * 62 / 100, y = cy - R * 82 / 100 + k * 26 / 1500;
            uint16_t c = mix(C_INFO, faceColor(g.m), k > 1100 ? (k - 1100) * 16 / 400 : 0);
            cv.fillTriangle(x - 5, y + 5, x + 5, y + 5, x, y - 7, c);
            cv.fillSmoothCircle(x, y + 7, 6, c);
            break;
        }
        case M_DIZZY:  // 头顶转星星
            for (int i = 0; i < 3; i++) {
                float a = t / 380.0f + i * 2.094f;
                if (sinf(a) < -0.2f) continue;  // 转到后面去了
                drawStar(160 + lroundf(cosf(a) * 64), 47 + lroundf(sinf(a) * 9), 6, C_WARN);
            }
            break;
        case M_SLEEP:  // 飘上去的 z
            for (int i = 0; i < 3; i++) {
                float p = fmodf(t / 2700.0f + i / 3.0f, 1.0f);
                int k = (int)(sinf(p * PI) * 14);
                txt("z", 240 + (int)(p * 34), 80 - (int)(p * 44), p < 0.33f ? F_N9 : p < 0.66f ? F_N12 : F_N18, mix(C_BG, C_SUB, k), middle_center);
            }
            break;
        case M_HAPPY: {  // 闪星
            int k = (t / 180) % 4;
            drawStar(58, 62, k < 2 ? 8 : 5, C_WARN);
            drawStar(268, 56, k < 2 ? 5 : 8, C_WARN);
            drawStar(288, 96, k % 2 ? 4 : 3, C_WARN);
            break;
        }
        case M_THINK: {  // 冒出来的想法泡泡
            int n = (t / 350) % 4;
            const int bx[] = {252, 266, 284}, by[] = {70, 56, 42}, br[] = {3, 5, 8};
            for (int i = 0; i < 3; i++) cv.fillSmoothCircle(bx[i], by[i], br[i], i < n ? C_INFO : C_TRACK);
            break;
        }
        default: break;
    }
}
// 左上：语音对象（点这里切换）
// 某一家（0 claude 1 codex）的会话在干什么：0 没有会话 1 空闲 2 工作中 3 等你（等输入或待授权）
int srcActivity(int si)
{
    int a = 0;
    for (auto& s : sessions) {
        if (!s.used || (strcmp(s.src, "codex") == 0) != (si == 1)) continue;
        int v = !strcmp(s.state, "working") ? 2 : (!strcmp(s.state, "waiting") || !strcmp(s.state, "asking")) ? 3 : 1;
        a = max(a, v);
    }
    return a;
}
// 脸页顶部、语音对象药丸右边：两家各一个小标签，同时看到 Claude 和 Codex 的运行情况
void drawSrcChips(int x)
{
    for (int si = 0; si < 2; si++) {
        int a = srcActivity(si);
        if (!a) continue;
        cv.fillSmoothRoundRect(x, 5, 58, 24, 12, C_CARD);
        drawBadge(x + 13, 17, si, 8);
        txt(a == 2 ? "工作" : a == 3 ? "等你" : "空闲", x + 25, 18, F_S, a == 2 ? C_OK : a == 3 ? C_WARN : C_DIM);
        x += 62;
    }
}
void drawFaceTarget()
{
    const char* name = voiceTarget ? "Codex" : "Claude";
    int w = 30 + txtW(name, F_N9) + 10;
    cv.fillSmoothRoundRect(5, 5, w, 24, 12, C_CARD);
    drawBadge(18, 17, voiceTarget, 8);
    txt(name, 31, 18, F_N9, srcColor(voiceTarget));
    drawSrcChips(5 + w + 4);
}
// 右上：语音状态
void drawVoiceChip(uint32_t t)
{
    if (voice == VS_IDLE) return;
    uint16_t c = voice == VS_LISTEN ? C_OK : voice == VS_THINK ? C_INFO : srcColor(voiceTarget);
    cv.fillSmoothRoundRect(238, 5, 77, 24, 12, C_CARD);
    txt(voice == VS_LISTEN ? "在听" : voice == VS_THINK ? "在想" : "在说", 308, 17, F_CN, c, middle_right);
    if (voice == VS_THINK) {
        for (int i = 0; i < 3; i++) cv.fillSmoothCircle(249 + i * 8, 17 - ((t / 200) % 4 == (uint32_t)i ? 3 : 0), 2, c);
    } else {  // 跟着音量跳的四根小柱
        static const float gain[] = {0.55f, 1.0f, 0.75f, 0.4f};
        float lv = min(1.0f, voiceLevel / 9000.0f);
        for (int i = 0; i < 4; i++) {
            int h = 4 + (int)(lv * 12 * gain[i] * (0.7f + 0.3f * sinf(t / 90.0f + i * 1.9f)));
            cv.fillSmoothRoundRect(247 + i * 6, 17 - h / 2, 4, h, 2, c);
        }
    }
}
// 身体以外会动的区域。不能碰到左上角的药丸、字幕和状态栏（它们只在整屏重画时画）
int faceBoxes(const FaceGeom& g, Box* b)
{
    int n = 0, cy = lroundf(g.cy), R = lroundf(g.R);
    switch (g.m) {
        case M_WORK: b[n++] = {268, 32, 29, 29}; break;
        case M_WAIT: b[n++] = {252, 34, 53, 35}; break;
        case M_SWEAT: b[n++] = {(int16_t)(160 + R * 62 / 100 - 8), (int16_t)max(31, cy - R * 82 / 100 - 9), 17, 50}; break;
        case M_DIZZY: b[n++] = {88, 31, 146, 33}; break;
        case M_SLEEP: b[n++] = {226, 14, 66, 82}; break;
        case M_HAPPY:
            b[n++] = {48, 52, 20, 20};
            b[n++] = {258, 46, 20, 20};
            b[n++] = {282, 90, 12, 12};
            break;
        case M_THINK: b[n++] = {246, 32, 48, 44}; break;
        default: break;
    }
    if (bannerOn())
        b[n++] = {0, 0, 320, 68};  // 横幅会滑过顶部一条
    else if (voice != VS_IDLE)
        b[n++] = {236, 3, 82, 28};
    return n;
}
Box facePrev[10];
int facePrevN = 0;
FaceGeom fg;
void drawFaceDynamic(const FaceGeom& g)
{
    drawBlob(g);
    drawFaceProp(g);
    if (bannerOn()) {
        drawFaceTarget();
        drawVoiceChip(g.t);
        drawBanner();
    } else
        drawVoiceChip(g.t);
}
void faceRemember(const FaceGeom& g) { fa.bx = g.body.x, fa.by = g.body.y, fa.bw = g.body.w, fa.bh = g.body.h; }
void drawFace()  // 整屏
{
    Mood m = currentMood();
    const char* cap = faceCaption();
    faceGeom(fg, m, cap != nullptr);
    drawFaceTarget();
    drawFaceDynamic(fg);
    if (cap) {  // 字幕或等待输入的气泡
        bool note = voice == VS_IDLE;
        cv.fillSmoothRoundRect(6, 164, 308, 46, 10, C_CARD);
        if (note) cv.fillSmoothRoundRect(12, 172, 4, 30, 2, C_INFO);
        drawWrapped(cap, note ? 24 : 16, 169, note ? 282 : 290, 2, 19, F_CN, C_FG);
    }
    drawStatusBar();
    facePrevN = faceBoxes(fg, facePrev);
    faceRemember(fg);
}
void faceFast()  // 只重画会动的几块：身体（上一帧和这一帧占的区域合起来）和小道具
{
    Mood m = currentMood();
    uint32_t t0 = micros();
    faceGeom(fg, m, faceCaption() != nullptr);
    uint32_t t1 = micros();
    Box nb[10];
    int nn = faceBoxes(fg, nb);
    bool same = nn == facePrevN && !memcmp(nb, facePrev, nn * sizeof(Box));
    int l = min(fa.bx, fg.body.x), tp = min(fa.by, fg.body.y);
    int r = max(fa.bx + fa.bw, fg.body.x + fg.body.w), bt = max(fa.by + fa.bh, fg.body.y + fg.body.h);
    const Box u = {(int16_t)l, (int16_t)tp, (int16_t)(r - l), (int16_t)(bt - tp)};
    if (!same)
        for (int i = 0; i < facePrevN; i++) boxClear(facePrev[i]);
    for (int i = 0; i < nn; i++) boxClear(nb[i]);
    boxClear(u);
    uint32_t t2 = micros();
    drawFaceDynamic(fg);
    uint32_t t3 = micros();
    boxPush(u);
    auto inside = [&](const Box& b) { return b.x >= u.x && b.y >= u.y && b.x + b.w <= u.x + u.w && b.y + b.h <= u.y + u.h; };
    if (!same)
        for (int i = 0; i < facePrevN; i++)
            if (!inside(facePrev[i])) boxPush(facePrev[i]);
    for (int i = 0; i < nn; i++)
        if (!inside(nb[i])) boxPush(nb[i]);
    memcpy(facePrev, nb, sizeof(nb));
    facePrevN = nn;
    faceRemember(fg);
    faceUs[0] = t1 - t0, faceUs[1] = t2 - t1, faceUs[2] = t3 - t2, faceUs[3] = micros() - t3;
    static uint32_t lastStatus = 0;  // 状态栏里的倒计时两秒走一次就够
    uint32_t t = millis();
    if (t - lastStatus >= 2000) {
        lastStatus = t;
        const Box sb = {0, 212, 320, 28};
        boxClear(sb);
        drawStatusBar();
        boxPush(sb);
    }
}

// ---- 各页 ----
bool pageHeader(const char* title, int page, int si = -1)
{
    if (bannerOn()) return false;  // 横幅暂时顶替页眉
    if (si >= 0) {
        drawBadge(22, 16, si, 12);
        txt(title, 40, 17, F_N12, C_FG);
    } else
        txt(title, 12, 16, F_B, C_FG);
    int x = 320 - 12 - (V_COUNT - 2) * 12 - 14;
    for (int i = 1; i < V_COUNT; i++) {
        if (i == page) {
            cv.fillSmoothRoundRect(x, 13, 14, 6, 3, C_FG);
            x += 20;
        } else {
            cv.fillSmoothCircle(x + 2, 16, 2, C_DIM);
            x += 12;
        }
    }
    return true;
}
const char* noDataTitle(const Quota& q) { return !q.have ? "等待数据" : q.auth ? "需要重新登录" : "暂无额度数据"; }
const char* noDataSub(const Quota& q) { return !q.have ? "电脑端还没有发来额度" : q.auth ? "请在电脑上运行一次登录" : "用一次之后就会出现"; }
void drawStaleChip(int x, int cy)
{
    cv.drawRoundRect(x, cy - 10, 38, 20, 6, C_WARN);
    txt("过时", x + 19, cy, F_S, C_WARN, middle_center);
}
void drawQuotaBlock(int si, int y)  // 卡片 308×98
{
    auto& q = quota[si];
    const char* name = si ? "Codex" : "Claude";
    cv.fillSmoothRoundRect(6, y, 308, 98, 10, C_CARD);
    drawBadge(24, y + 19, si, 9);
    txt(name, 40, y + 20, F_N9, C_FG);
    drawStateTag(304, y + 19, srcState(si));
    if (!q.have || q.n == 0) {
        bool auth = q.have && q.auth;
        if (auth) iconLock(28, y + 58, C_WARN);
        txt(noDataTitle(q), auth ? 46 : 18, y + 52, F_CN, auth ? C_WARN : C_SUB);
        txt(noDataSub(q), auth ? 46 : 18, y + 73, F_S, C_DIM);
        return;
    }
    if (q.stale) drawStaleChip(40 + txtW(name, F_N9) + 8, y + 19);
    int n = min(q.n, 2);
    for (int i = 0; i < n; i++) {
        int cy = n == 1 ? y + 52 : y + 50 + i * 28;
        char b[40], left[20];
        fmtLeft(q.win[i].reset, left, sizeof(left));
        bool cn = (unsigned char)left[0] >= 0x80, none = !strcmp(left, "--");
        txt(fit(q.win[i].id, 50, F_S), 18, cy, F_S, C_SUB);
        snprintf(b, sizeof(b), "%d%%", q.win[i].pct);
        if (n == 1) {  // 只有一个窗口：进度条拉满一行，重置时间另起一行
            drawBar(72, cy - 5, 170, 10, q.win[i].pct, q.stale);
            txt(b, 304, cy + 1, F_N12, pctColor(q.win[i].pct, q.stale), middle_right);
            if (!cn && !none) snprintf(b, sizeof(b), "%s 后重置", left);
            if (!none) txt(cn ? left : b, 72, cy + 24, F_S, C_DIM);
        } else {
            drawBar(72, cy - 4, 112, 8, q.win[i].pct, q.stale);
            txt(b, 252, cy + 1, F_N12, pctColor(q.win[i].pct, q.stale), middle_right);
            if (!none) txt(cn ? "即将" : left, 304, cy, F_S, C_DIM, middle_right);
        }
    }
}
void drawQuotaPage()
{
    pageHeader("额度", V_QUOTA);
    drawQuotaBlock(0, 34);
    drawQuotaBlock(1, 138);
}
const Rect rRefresh = {226, 206, 88, 30};
void drawDetail(int si)
{
    pageHeader(si ? "Codex" : "Claude", si ? V_CODEX : V_CLAUDE, si);
    auto& q = quota[si];
    if (!q.have || q.n == 0)
        drawEmpty(160, 118, !q.have ? 3 : q.auth ? 2 : 0, noDataTitle(q), noDataSub(q));
    else {
        // 左：第一个窗口的环形表
        Win& w0 = q.win[0];
        const int cx = 76, cy = 116, r = 50;
        uint16_t c0 = pctColor(w0.pct, q.stale);
        cv.fillSmoothCircle(cx, cy, r + 6, C_TRACK);  // 抗锯齿的底环 + 实心弧 + 抗锯齿的内孔
        if (w0.pct > 0) {
            float a1 = -90 + 3.6f * constrain(w0.pct, 1, 100);
            cv.fillArc(cx, cy, r + 5, r - 6, -90, a1, c0);
            if (w0.pct < 100) {  // 两头收成圆角
                cv.fillSmoothCircle(cx, cy - r, 5, c0);
                cv.fillSmoothCircle(cx + lroundf(cosf(a1 * DEG_TO_RAD) * r), cy + lroundf(sinf(a1 * DEG_TO_RAD) * r), 5, c0);
            }
        }
        cv.fillSmoothCircle(cx, cy, r - 6, C_BG);
        char b[40], left[20];
        snprintf(b, sizeof(b), "%d", w0.pct);
        const IFont* nf = w0.pct >= 100 ? F_N18 : F_N24;
        int nw = txtW(b, nf);
        txt(b, cx - 7, cy - 4, nf, c0, middle_center);
        txt("%", cx - 7 + nw / 2 + 2, cy + 4, F_N9, c0);
        txt(q.win[0].id, cx, cy + 26, F_S, C_SUB, middle_center);
        // 右：重置倒计时 + 其余窗口
        int ry = q.n == 1 ? 92 : 44;
        fmtLeft(w0.reset, left, sizeof(left));
        bool cn = (unsigned char)left[0] >= 0x80;
        txt(cn || !strcmp(left, "--") ? "重置时间" : "距离重置还有", 150, ry - 2, F_S, C_DIM);
        txt(left, 150, ry + 29, cn ? F_L : F_N18, C_FG);
        for (int i = 1; i < q.n; i++) {
            int y = 98 + (i - 1) * 35;
            fmtLeft(q.win[i].reset, left, sizeof(left));
            snprintf(b, sizeof(b), "%s · %s", q.win[i].id, left);
            txt(b, 150, y + 7, F_S, C_SUB);
            snprintf(b, sizeof(b), "%d%%", q.win[i].pct);
            txt(b, 310, y + 7, F_N9, pctColor(q.win[i].pct, q.stale), middle_right);
            drawBar(150, y + 19, 160, 6, q.win[i].pct, q.stale);
        }
    }
    // 底部：数据新旧 + 刷新
    bool have = q.have && q.n > 0;
    uint16_t sc = !have ? C_DIM : q.stale ? C_WARN : C_OK;
    cv.fillSmoothCircle(16, 221, 3, sc);
    txt(!have ? "没有数据" : q.stale ? "数据可能已过时" : "数据为最新", 26, 221, F_S, have && q.stale ? C_WARN : C_SUB);
    cv.fillSmoothRoundRect(rRefresh.x, rRefresh.y, rRefresh.w, rRefresh.h, 15, C_CARD);
    arcStroke(250, 221, 6, 20, 290, 1.1f, C_FG);  // 开口朝右上的圆弧 + 箭头
    cv.fillTriangle(249, 211, 257, 214, 251, 220, C_FG);
    txt("刷新", 264, 221, F_CN, C_FG);
}
void drawSessions()
{
    int n = 0;
    for (auto& s : sessions) n += s.used;
    bool hdr = pageHeader("会话", V_SESSIONS);
    if (!n) {
        if (online())
            drawEmpty(160, 122, 0, "没有活动的会话", "在电脑上开始一次 Claude 或 Codex 对话");
        else
            drawEmpty(160, 122, 1, "未连接电脑", "检查 USB 线或 Wi-Fi 连接");
        return;
    }
    char b[8];
    snprintf(b, sizeof(b), "%d", n);
    if (hdr) {
        cv.fillSmoothRoundRect(50, 8, 22, 17, 8, C_CARD);
        txt(b, 61, 17, F_S, C_SUB, middle_center);
    }
    const int rh = n <= 6 ? 32 : 24;
    cv.fillSmoothRoundRect(6, 34, 308, n * rh + 4, 10, C_CARD);
    int y = 36, i = 0;
    for (auto& s : sessions) {
        if (!s.used) continue;
        int cy = y + rh / 2;
        if (i++) cv.drawFastHLine(36, y, 268, C_LINE);
        drawBadge(22, cy, srcIndex(s.src), 8);
        txt(fit(s.name[0] ? s.name : s.id, 196, F_CN), 38, cy, F_CN, C_FG);
        drawStateTag(304, cy, s.state);
        y += rh;
    }
}
const char* brightLabel[] = {"低", "中", "高", "最高"};
void drawToggle(int xr, int cy, bool on, uint16_t c = C_OK)
{
    cv.fillSmoothRoundRect(xr - 40, cy - 10, 40, 20, 10, on ? c : C_TRACK);
    cv.fillSmoothCircle(on ? xr - 10 : xr - 30, cy, 7, on ? C_FG : C_SUB);
}
void drawSettings()
{
    if (pageHeader("设置", V_SETTINGS)) txt("v" FW_VERSION, 52, 17, F_S, C_DIM);
    static const char* const names[] = {"屏幕亮度", "灯带", "音量", "舵机动作", "勿扰", "唤醒词", "Wi-Fi"};
    for (int i = 0; i < 7; i++) {  // 行的位置和 onTap 里的 (y - 34) / 29 对应
        int y = 34 + i * 29, cy = y + 13;
        cv.fillSmoothRoundRect(6, y, 308, 26, 8, C_CARD);
        txt(names[i], 16, cy, F_CN, C_FG);
        switch (i) {
            case 0:  // 四档亮度
                for (int k = 0; k < 4; k++) cv.fillSmoothRoundRect(252 + k * 14, cy - 7, 10, 14, 3, k <= cfg.bright ? C_WARN : C_TRACK);
                txt(brightLabel[cfg.bright], 242, cy, F_S, C_SUB, middle_right);
                break;
            case 1: drawToggle(306, cy, cfg.leds); break;
            case 2: {  // [-] 五格 [+]，命中区：x 140..231 减，x >= 232 加
                cv.fillSmoothRoundRect(150, y + 2, 42, 22, 11, C_CARD2);
                cv.fillSmoothRoundRect(264, y + 2, 42, 22, 11, C_CARD2);
                cv.drawWideLine(166, cy, 176, cy, 1.2f, C_FG);
                cv.drawWideLine(280, cy, 290, cy, 1.2f, C_FG);
                cv.drawWideLine(285, cy - 5, 285, cy + 5, 1.2f, C_FG);
                for (int k = 0; k < 5; k++) cv.fillSmoothRoundRect(200 + k * 12, cy + 8 - (6 + k * 3), 8, 6 + k * 3, 2, k < cfg.vol ? C_OK : C_TRACK);
                break;
            }
            case 3: drawToggle(306, cy, cfg.motion); break;
            case 4: drawToggle(306, cy, cfg.dnd, C_WARN); break;
            case 5: {  // 点一下换下一个：关 → 你好小智 → Hi Stack Chan → 关
                bool on = cfg.wake > 0;
                drawToggle(306, cy, on);
                const char* v = !on ? "关" : wkErr ? "模型没装上" : WAKE_WORDS[cfg.wake - 1].label;
                txt(v, 256, cy, F_CN, on && !wkErr ? C_FG : C_DIM, middle_right);
                break;
            }
            case 6: {
                // 点这一行进 Wi-Fi 子页面。右边是一句话的现状
                bool on = online(), wifi = wsUp && !usbActive(), up = WiFi.status() == WL_CONNECTED;
                const char* v = pcState == PC_PAIRING ? "等待配对" : on && wifi ? "已连接电脑" : on ? "USB 已连接" : up ? "找不到电脑" : wcfg.ssid[0] ? "正在连接" : "未配置";
                cv.drawWideLine(300, cy - 5, 305, cy, 1.2f, C_DIM);
                cv.drawWideLine(305, cy, 300, cy + 5, 1.2f, C_DIM);
                txt(v, 292, cy, F_CN, on ? C_FG : C_DIM, middle_right);
                cv.fillSmoothCircle(292 - txtW(v, F_CN) - 10, cy, 3, pcState == PC_PAIRING ? C_WARN : !on ? C_DIM : wifi ? C_INFO : C_OK);
            }
        }
    }
}

uint32_t transAt = 0;
int transDir = 0, navDir = 0;  // transDir：1 从右 -1 从左 2 从下；navDir：滑动手势给的方向
// ---- Wi-Fi 子页面：状态、选择网络、输入密码、忘记网络 ----
enum { WS_NONE, WS_CONNECTING, WS_UP, WS_BADPASS, WS_NOAP };
int wifiUiState()
{
    if (dbgWs >= 0) return dbgWs;
    if (!wcfg.ssid[0]) return WS_NONE;
    if (WiFi.status() == WL_CONNECTED) return WS_UP;
    uint8_t r = wifiFailReason;
    if (r == 15 || r == 202 || r == 204 || r == 2) return WS_BADPASS;  // 握手超时 / 认证失败
    if (r == 201) return WS_NOAP;
    return WS_CONNECTING;
}
int pcUiState() { return dbgPc >= 0 ? dbgPc : pcState; }
const char* pairCodeShown() { return pairCode[0] ? pairCode : "4821"; }  // 后者只在调试强制显示时用到
int listTop = 0;
// 屏幕键盘。密码只放在内存里的 kbBuf，不进任何串口输出
char kbSsid[33] = "", kbBuf[65] = "";
int kbLen = 0, kbLayer = 0, kbPressed = -1;  // kbLayer：0 小写 1 大写 2 数字符号 3 更多符号
bool kbShow = false;
uint32_t kbTaps = 0;
void kbWipe()
{
    memset(kbBuf, 0, sizeof(kbBuf));
    kbLen = 0, kbLayer = 0, kbShow = false, kbPressed = -1;
}
void wifiOpen(uint8_t page)
{
    if (page != WP_KEYS) kbWipe();
    wifiPage = page;
    uiDirty = true;
    if (page == WP_LIST) {
        listTop = 0;
        if (scanState != 1 && (scanState != 2 || millis() - scanAt > 30000)) startScan(false);
    }
}
void subHeader(const char* title)
{
    if (bannerOn()) return;
    cv.drawWideLine(16, 9, 9, 16, 1.3f, C_SUB);
    cv.drawWideLine(9, 16, 16, 23, 1.3f, C_SUB);
    txt(title, 28, 16, F_B, C_FG);
}
void drawSignal(int x, int cy, int rssi, uint16_t c)
{
    int lv = rssi > -55 ? 4 : rssi > -67 ? 3 : rssi > -78 ? 2 : 1;
    for (int k = 0; k < 4; k++) cv.fillSmoothRoundRect(x + k * 6, cy + 7 - (4 + k * 4), 4, 4 + k * 4, 1, k < lv ? c : C_TRACK);
}
void drawButton(const Rect& r, const char* label, uint16_t bg, uint16_t fg)
{
    cv.fillSmoothRoundRect(r.x, r.y, r.w, r.h, 12, bg);
    txt(label, r.x + r.w / 2, r.y + r.h / 2, F_B, fg, middle_center);
}
const Rect rWifiPick = {6, 190, 151, 44}, rWifiForget = {163, 190, 151, 44}, rWifiPc = {6, 110, 308, 74};
void drawWifiStatus()
{
    subHeader("Wi-Fi");
    int ws = wifiUiState(), pc = pcUiState();
    if (pc == PC_PAIRING) {  // 等电脑确认：配对码放到最大
        cv.fillSmoothRoundRect(6, 36, 308, 148, 12, C_CARD);
        txt("配对码", 160, 56, F_CN, C_SUB, middle_center);
        const char* code = pairCodeShown();
        for (int i = 0; i < 4; i++) {
            cv.fillSmoothRoundRect(52 + i * 56, 72, 48, 62, 10, C_CARD2);
            char ch[2] = {code[i], 0};
            txt(ch, 76 + i * 56, 104, F_N24, C_FG, middle_center);
        }
        txt("请在电脑菜单栏里确认", 160, 158, F_CN, C_INFO, middle_center);
        txt(fit(wcfg.ssid, 290, F_S), 160, 210, F_S, C_DIM, middle_center);
        return;
    }
    // 网络
    cv.fillSmoothRoundRect(6, 36, 308, 68, 12, C_CARD);
    static const char* const WL[] = {"未配置", "正在连接", "已连接", "密码可能不对", "找不到这个网络"};
    const uint16_t wc[] = {C_DIM, C_INFO, C_OK, C_BAD, C_WARN};
    const char* name = ws == WS_NONE ? "还没有选网络" : wcfg.ssid[0] ? wcfg.ssid : "示例网络";
    int tw = txtW(WL[ws], F_CN);
    txt(fit(name, 270 - tw, F_CN), 16, 56, F_CN, ws == WS_NONE ? C_SUB : C_FG);
    txt(WL[ws], 304, 56, F_CN, wc[ws], middle_right);
    cv.fillSmoothCircle(304 - tw - 9, 56, 3, wc[ws]);
    if (ws == WS_UP) {
        bool real = WiFi.status() == WL_CONNECTED;
        txt(real ? WiFi.localIP().toString().c_str() : "192.168.0.0", 16, 84, F_S, C_SUB);
        drawSignal(280, 84, real ? WiFi.RSSI() : -60, C_OK);
    } else
        txt(ws == WS_NONE ? "点「选择网络」开始" : ws == WS_BADPASS ? "重新选这个网络再输一次密码" : ws == WS_NOAP ? "离路由器近一点，或换一个网络" : "稍等一下…", 16, 84, F_S, C_DIM);
    // 电脑
    cv.fillSmoothRoundRect(6, 110, 308, 74, 12, C_CARD);
    txt("电脑", 16, 130, F_CN, C_SUB);
    const char* st;
    const char* sub = "";
    uint16_t c = C_DIM;
    bool usb = usbActive() && dbgPc < 0;
    if (usb) st = "已连接（USB）", c = C_OK, sub = "拔掉 USB 后会改走 Wi-Fi";
    else if (wsUp && dbgPc < 0) st = "已连接（Wi-Fi）", c = C_INFO;
    else if (pc == PC_REJECTED) st = "配对被拒绝", c = C_BAD, sub = "点这里重新配对";
    else if (pc == PC_TIMEOUT) st = "配对超时", c = C_WARN, sub = "点这里重新配对";
    else if (pc == PC_LOCALONLY) st = "电脑没有打开 Wi-Fi 连接", c = C_WARN, sub = "在电脑菜单栏里打开后会自动重试";
    else if (pc == PC_BUSY) st = "电脑正忙", c = C_WARN, sub = "过一会儿自动重试";
    else if (ws != WS_UP) st = "未连接", sub = "连上 Wi-Fi 后会自动找电脑";
    else st = "正在找电脑", c = C_INFO, sub = "电脑和机器人要在同一个网络里";
    txt(st, 304, 130, F_CN, c == C_DIM ? C_SUB : C_FG, middle_right);
    cv.fillSmoothCircle(304 - txtW(st, F_CN) - 9, 130, 3, c);
    txt(sub, 16, 160, F_S, C_DIM);
    drawButton(rWifiPick, "选择网络", C_INFO, C_BG);
    if (wcfg.ssid[0] || dbgWs > 0) drawButton(rWifiForget, "忘记此网络", C_CARD, C_BAD);
}
const Rect rListScan = {224, 2, 92, 30}, rListUp = {276, 36, 38, 96}, rListDown = {276, 138, 38, 96};
void drawWifiList()
{
    subHeader("选择网络");
    if (!bannerOn()) {
        cv.fillSmoothRoundRect(rListScan.x, rListScan.y + 3, rListScan.w, 24, 12, C_CARD);
        txt(scanState == 1 ? "扫描中…" : "重新扫描", rListScan.x + rListScan.w / 2, 17, F_S, scanState == 1 ? C_DIM : C_INFO, middle_center);
    }
    if (netCount == 0) {
        txt(scanState == 1 ? "正在扫描附近的网络…" : scanState == 3 ? "扫描失败，点右上角再试" : "没有找到网络", 160, 126, F_CN, C_SUB, middle_center);
        return;
    }
    listTop = constrain(listTop, 0, max(0, netCount - 4));
    for (int i = 0; i < 4 && listTop + i < netCount; i++) {  // 行的位置和 wifiTap 里的 (y - 36) / 50 对应
        const Net& n = nets[listTop + i];
        int y = 36 + i * 50, cy = y + 23;
        bool cur = !strcmp(n.ssid, wcfg.ssid);
        cv.fillSmoothRoundRect(6, y, 264, 46, 10, C_CARD);
        drawSignal(16, cy, n.rssi, cur ? C_OK : C_FG);
        txt(fit(n.ssid, n.lock ? 186 : 214, F_CN), 48, cy, F_CN, cur ? C_OK : C_FG);
        if (n.lock) iconLock(254, cy, C_DIM);
    }
    bool up = listTop > 0, down = listTop + 4 < netCount;
    cv.fillSmoothRoundRect(rListUp.x, rListUp.y, rListUp.w, rListUp.h, 10, C_CARD);
    cv.fillSmoothRoundRect(rListDown.x, rListDown.y, rListDown.w, rListDown.h, 10, C_CARD);
    cv.fillTriangle(295, 76, 286, 90, 304, 90, up ? C_FG : C_TRACK);
    cv.fillTriangle(295, 194, 286, 180, 304, 180, down ? C_FG : C_TRACK);
}
// 键盘
enum { K_SHIFT = 256, K_BKSP, K_LAYER, K_CANCEL, K_SPACE, K_OK, K_SHOW };
struct KbKey {
    Rect r;
    int code;
};
const char* const KB_ROWS[4][3] = {{"qwertyuiop", "asdfghjkl", "zxcvbnm"},
                                   {"QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"},
                                   {"1234567890", "-/:;()$&@", ".,?!'\"_"},
                                   {"[]{}#%^*+=", "\\|~<>`@&$", ".,?!'\"_"}};
const Rect rKbField = {6, 32, 244, 32};
int kbKeys(KbKey* k, int layer)
{
    int n = 0;
    const char* const* rows = KB_ROWS[layer];
    for (int i = 0; i < 10; i++) k[n++] = {{i * 32, 68, 32, 43}, rows[0][i]};
    for (int i = 0; i < 9; i++) k[n++] = {{16 + i * 32, 111, 32, 43}, rows[1][i]};
    k[n++] = {{0, 154, 48, 43}, K_SHIFT};
    for (int i = 0; i < 7; i++) k[n++] = {{48 + i * 32, 154, 32, 43}, rows[2][i]};
    k[n++] = {{272, 154, 48, 43}, K_BKSP};
    k[n++] = {{0, 197, 56, 43}, K_LAYER};
    k[n++] = {{56, 197, 60, 43}, K_CANCEL};
    k[n++] = {{116, 197, 100, 43}, K_SPACE};
    k[n++] = {{216, 197, 104, 43}, K_OK};
    k[n++] = {{252, 30, 68, 36}, K_SHOW};
    return n;
}
bool kbCanOk() { return kbLen >= 8; }  // WPA 密码至少 8 位
void kbDrawKey(const KbKey& k, bool pressed)
{
    const Rect& r = k.r;
    cv.fillRect(r.x, r.y, r.w, r.h, C_BG);
    bool special = k.code >= 256;
    uint16_t bg = special ? C_CARD2 : C_CARD, fg = C_FG;
    if (k.code == K_OK) bg = kbCanOk() ? C_OK : C_TRACK, fg = kbCanOk() ? C_BG : C_DIM;
    if (k.code == K_SHIFT && kbLayer == 1) bg = C_FG, fg = C_BG;
    if (pressed) bg = C_INFO, fg = C_BG;
    cv.fillSmoothRoundRect(r.x + 2, r.y + 2, r.w - 4, r.h - 4, 7, bg);
    int cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    switch (k.code) {
        case K_SHIFT:
            if (kbLayer < 2) {
                cv.fillTriangle(cx, cy - 10, cx - 9, cy, cx + 9, cy, fg);
                cv.fillRect(cx - 4, cy, 9, 8, fg);
            } else
                txt(kbLayer == 2 ? "#+=" : "123", cx, cy, F_N9, fg, middle_center);
            break;
        case K_BKSP:
            cv.fillTriangle(cx - 13, cy, cx - 5, cy - 8, cx - 5, cy + 8, fg);
            cv.fillRect(cx - 5, cy - 8, 17, 17, fg);
            cv.drawWideLine(cx, cy - 3, cx + 6, cy + 3, 1.0f, bg);
            cv.drawWideLine(cx, cy + 3, cx + 6, cy - 3, 1.0f, bg);
            break;
        case K_LAYER: txt(kbLayer < 2 ? "123" : "abc", cx, cy, F_N9, fg, middle_center); break;
        case K_CANCEL: txt("取消", cx, cy, F_CN, C_SUB, middle_center); break;
        case K_SPACE: cv.fillSmoothRoundRect(cx - 22, cy + 4, 44, 4, 2, pressed ? fg : C_DIM); break;
        case K_OK: txt("连接", cx, cy, F_B, fg, middle_center); break;
        case K_SHOW: txt(kbShow ? "隐藏" : "显示", cx, cy, F_S, pressed ? fg : C_INFO, middle_center); break;
        default: {
            char ch[2] = {(char)k.code, 0};
            txt(ch, cx, cy - (k.code == '_' ? 4 : 0), F_N12, fg, middle_center);
        }
    }
}
// 输入框：默认只把最后一个字符显示成明文，其余打点；太长时只显示末尾
void kbDrawField()
{
    const Rect& r = rKbField;
    cv.fillRect(r.x, r.y - 2, r.w, r.h + 4, C_BG);
    cv.fillSmoothRoundRect(r.x, r.y, r.w, r.h, 9, C_CARD2);
    cv.drawRoundRect(r.x, r.y, r.w, r.h, 9, C_LINE);
    int cy = r.y + r.h / 2;
    if (kbLen == 0) {
        txt("输入密码", r.x + 12, cy, F_S, C_DIM);
        return;
    }
    int w = 0;
    for (int i = 0; i < kbLen; i++) {
        char ch[2] = {kbBuf[i], 0};
        w += (kbShow || i == kbLen - 1) ? txtW(ch, F_N9) + 1 : 9;
    }
    int avail = r.w - 26, x = r.x + 12 - max(0, w - avail);
    cv.setClipRect(r.x + 8, r.y + 2, r.w - 14, r.h - 4);
    for (int i = 0; i < kbLen; i++) {
        if (kbShow || i == kbLen - 1) {
            char ch[2] = {kbBuf[i], 0};
            txt(ch, x, cy, F_N9, C_FG);
            x += txtW(ch, F_N9) + 1;
        } else {
            cv.fillSmoothCircle(x + 4, cy, 3, C_SUB);
            x += 9;
        }
    }
    cv.fillRect(x + 2, cy - 9, 2, 18, C_INFO);
    cv.clearClipRect();
}
void drawWifiKeys()
{
    if (!bannerOn()) {
        txt("密码", 10, 16, F_S, C_DIM);
        txt(fit(kbSsid, 200, F_CN), 44, 16, F_CN, C_FG);
        char cnt[8];
        snprintf(cnt, sizeof(cnt), "%d", kbLen);
        txt(cnt, 312, 16, F_S, kbCanOk() ? C_OK : C_DIM, middle_right);
    }
    kbDrawField();
    KbKey k[40];
    int n = kbKeys(k, kbLayer);
    for (int i = 0; i < n; i++) kbDrawKey(k[i], i == kbPressed);
}
int kbHit(int x, int y)
{
    KbKey k[40];
    int n = kbKeys(k, kbLayer);
    for (int i = n - 1; i >= 0; i--)
        if (k[i].r.hit(x, y)) return i;
    if (y >= 111 && y < 154) return x < 16 ? 10 : 18;  // 第二行两头的空隙算给最边上的键
    return -1;
}
void pushRect(const Rect& r)
{
    const Box b = {(int16_t)r.x, (int16_t)r.y, (int16_t)r.w, (int16_t)r.h};
    boxPush(b);
}
// 手指按下：把那个键点亮（只重画并推送这一个键）
void kbPress(int x, int y)
{
    int i = kbHit(x, y);
    if (i < 0 || transDir) return;
    KbKey k[40];
    kbKeys(k, kbLayer);
    kbPressed = i;
    kbDrawKey(k[i], true);
    pushRect(k[i].r);
}
void kbTap(int x, int y)
{
    KbKey k[40];
    int n = kbKeys(k, kbLayer), i = kbHit(x, y), was = kbPressed;
    kbPressed = -1;
    kbTaps++;
    bool full = transDir != 0 || bannerOn();
    bool couldOk = kbCanOk();
    if (i >= 0) {
        int c = k[i].code;
        if (c == K_SHIFT) kbLayer ^= 1, full = true;
        else if (c == K_LAYER) kbLayer = kbLayer < 2 ? 2 : 0, full = true;
        else if (c == K_BKSP) {
            if (kbLen > 0) kbBuf[--kbLen] = 0;
        } else if (c == K_SHOW) kbShow = !kbShow;
        else if (c == K_CANCEL) {
            wifiOpen(WP_LIST);
            return;
        } else if (c == K_OK) {
            if (kbCanOk()) {
                wifiJoin(kbSsid, kbBuf);
                sendWifiState("saved");
                wifiOpen(WP_STATUS);
                return;
            }
        } else if (kbLen < 63) {
            kbBuf[kbLen++] = c == K_SPACE ? ' ' : (char)c;
            kbBuf[kbLen] = 0;
            if (kbLayer == 1) kbLayer = 0, full = true;  // 大写只管一个字母
        }
    }
    if (full) {
        uiDirty = true;
        return;
    }
    // 只重画变了的几块：输入框、字数、松开的键、"连接"键
    kbDrawField();
    pushRect({rKbField.x, rKbField.y - 2, rKbField.w, rKbField.h + 4});
    cv.fillRect(280, 4, 40, 24, C_BG);
    char cnt[8];
    snprintf(cnt, sizeof(cnt), "%d", kbLen);
    txt(cnt, 312, 16, F_S, kbCanOk() ? C_OK : C_DIM, middle_right);
    pushRect({280, 4, 40, 24});
    for (int j : {was, i, couldOk != kbCanOk() ? n - 2 : -1, n - 1})
        if (j >= 0) kbDrawKey(k[j], false), pushRect(k[j].r);
}
// 调试用：像手指一样点出一个字符（需要时先点切换键），返回点了几下；键盘上没有这个字符返回 0
int kbTypeChar(char ch)
{
    int target = -1;
    for (int L = 0; L < 4 && target < 0; L++)
        for (int r = 0; r < 3; r++)
            if (ch != ' ' && strchr(KB_ROWS[L][r], ch)) target = L;
    if (ch == ' ') target = kbLayer;
    if (target < 0) return 0;
    KbKey k[40];
    int taps = 0;
    auto tapCode = [&](int code) {
        int n = kbKeys(k, kbLayer);
        for (int i = 0; i < n; i++)
            if (k[i].code == code) {
                kbTap(k[i].r.x + k[i].r.w / 2, k[i].r.y + k[i].r.h / 2);
                taps++;
                return;
            }
    };
    for (int guard = 0; guard < 3 && kbLayer != target; guard++) {
        if ((kbLayer < 2) != (target < 2)) tapCode(K_LAYER);
        else tapCode(K_SHIFT);
    }
    if (kbLayer == target) tapCode(ch == ' ' ? K_SPACE : ch);
    return taps;
}
const Rect rForgetNo = {6, 168, 151, 56}, rForgetYes = {163, 168, 151, 56};
void drawWifiForget()
{
    subHeader("忘记此网络");
    cv.fillSmoothRoundRect(6, 40, 308, 116, 12, C_CARD);
    cv.fillSmoothCircle(160, 68, 14, mix(C_CARD, C_BAD, 5));
    iconBang(160, 67, C_BAD);
    txt(fit(wcfg.ssid[0] ? wcfg.ssid : "示例网络", 280, F_B), 160, 102, F_B, C_FG, middle_center);
    txt("忘记后不会再自动连这个网络", 160, 128, F_S, C_SUB, middle_center);
    drawButton(rForgetNo, "取消", C_CARD, C_FG);
    drawButton(rForgetYes, "忘记", C_BAD, C_BG);
}
void drawWifi()
{
    switch (wifiPage) {
        case WP_LIST: drawWifiList(); break;
        case WP_KEYS: drawWifiKeys(); break;
        case WP_FORGET: drawWifiForget(); break;
        default: drawWifiStatus();
    }
}
void wifiPickNet(const Net& n)
{
    if (n.lock) {
        kbWipe();
        cp(kbSsid, sizeof(kbSsid), n.ssid);
        wifiPage = WP_KEYS;
    } else {  // 开放网络不用密码
        wifiJoin(n.ssid, "");
        sendWifiState("saved");
        wifiOpen(WP_STATUS);
    }
}
void wifiTap(int x, int y)
{
    bool back = y < 34 && x < 120;
    switch (wifiPage) {
        case WP_STATUS:
            if (back) wifiPage = WP_NONE;
            else if (rWifiPick.hit(x, y)) wifiOpen(WP_LIST);
            else if (rWifiForget.hit(x, y) && wcfg.ssid[0]) wifiOpen(WP_FORGET);
            else if (rWifiPc.hit(x, y) && pairStopped) {  // 被拒绝或超时后，要用户再点一次才重新配对
                pairStopped = false, pcState = PC_SEARCH;
                wsNextTry = millis() + 200;
            }
            break;
        case WP_LIST:
            if (back) wifiOpen(WP_STATUS);
            else if (rListScan.hit(x, y)) startScan(false);
            else if (rListUp.hit(x, y)) listTop = max(0, listTop - 4);
            else if (rListDown.hit(x, y)) listTop = min(max(0, netCount - 4), listTop + 4);
            else if (y >= 36 && x < 272) {
                int i = listTop + (y - 36) / 50;
                if (i < netCount) wifiPickNet(nets[i]);
            }
            break;
        case WP_FORGET:
            if (back || rForgetNo.hit(x, y)) wifiOpen(WP_STATUS);
            else if (rForgetYes.hit(x, y)) {
                wifiForget();
                wifiOpen(WP_STATUS);
            }
            break;
        default: break;
    }
}
// 自己会变的状态凑成签名，变了就重画
int wifiSig()
{
    if (!wifiPage) return 0;
    return wifiPage | wifiUiState() << 3 | pcUiState() << 6 | scanState << 9 | (usbActive() ? 1 : 0) << 11 | (wsUp ? 1 : 0) << 12 | (netCount & 15) << 13;
}

// ---- 授权卡片 ----
// 全屏只留一个强调色：来源的颜色（Claude 橙、Codex 蓝），用在"按住允许"和倒计时上；其余都是中性色。
// 卡片不描边，靠比底色亮一档来分层。
uint32_t holdStart = 0, holdPreviewMs = 0, holdPreviewUntil = 0;
Rect rAllow, rDeny, rPc;  // 点按区域：比画出来的胶囊高，一直到屏幕底边
const int ASK_BTN_Y = 180, ASK_BTN_H = 50;
Rect askVis(const Rect& r) { return {r.x + 4, ASK_BTN_Y, r.w - 8, ASK_BTN_H}; }
void layoutAsk(const Ask& a)
{
    if (a.allow) {
        rAllow = {4, 170, 152, 70};
        rDeny = {156, 170, 82, 70};
        rPc = {238, 170, 78, 70};
    } else {
        rAllow = {0, 0, 0, 0};
        rDeny = {4, 170, 156, 70};
        rPc = {160, 170, 156, 70};
    }
}
// 右上角的小圆环：剩余时间。最后 5 秒变红
const Box ASK_RING = {274, 6, 40, 40};
void drawAskCountdown(const Ask& a, uint32_t now)
{
    int32_t left = (int32_t)(a.deadline - now);
    if (left < 0) left = 0;
    bool urgent = left < 5000;
    uint16_t c = urgent ? C_BAD : srcColor(srcIndex(a.src));
    int cx = 294, cy = 26;
    float sweep = 360.0f * left / max<uint32_t>(a.ttlMs, 1);
    cv.fillArc(cx, cy, 17, 14, 0, 360, C_TRACK);
    if (sweep > 1) cv.fillArc(cx, cy, 17, 14, 270 - sweep, 270, c);
    char h[8];
    snprintf(h, sizeof(h), "%ld", (long)((left + 999) / 1000));
    txt(h, cx, cy + 1, F_N9, urgent ? C_BAD : C_FG, middle_center);
}
// "按住允许"：唯一的实心主按钮。按住 0.6 秒，一层更亮的颜色从左往右铺满
void drawAllowButton(const Ask& a, uint32_t now)
{
    if (!a.allow) return;
    const Rect r = askVis(rAllow);
    uint16_t c = srcColor(srcIndex(a.src));
    uint32_t held = holdStart ? now - holdStart : now < holdPreviewUntil ? holdPreviewMs : 0;
    int p = held ? min<int>(r.w, held * r.w / 600) : 0;
    cv.fillSmoothRoundRect(r.x, r.y, r.w, r.h, r.h / 2, c);
    if (p > 0) {
        cv.setClipRect(r.x, r.y, p, r.h);
        cv.fillSmoothRoundRect(r.x, r.y, r.w, r.h, r.h / 2, mix(c, C_FG, 9));
        cv.clearClipRect();
    }
    txt("按住允许", r.x + r.w / 2, r.y + r.h / 2, F_B, rgb(24, 18, 16), middle_center);
}
// 授权卡片的局部刷新：倒计时每 250 毫秒走一次，按住时逐帧重画允许按钮
void askFast()
{
    static uint32_t lastCd = 0;
    static bool wasHolding = false;
    uint32_t now = millis();
    Ask& a = asks[0];
    bool holding = holdStart || now < holdPreviewUntil;
    if ((holding || wasHolding) && a.allow) {
        const Rect r = askVis(rAllow);
        const Box b = {(int16_t)r.x, (int16_t)r.y, (int16_t)r.w, (int16_t)r.h};
        boxClear(b);
        drawAllowButton(a, now);
        boxPush(b);
    }
    wasHolding = holding;
    if (now - lastCd >= 250) {
        lastCd = now;
        boxClear(ASK_RING);
        drawAskCountdown(a, now);
        boxPush(ASK_RING);
    }
}
// 从命令框上沿探出头来的小 Bloub，歪着头看命令
void drawAskPeek(int si, int cx, int cy, float R, int clipB)
{
    static FaceGeom g;
    const bloub::ExprDef& d = bloub::exprDef(bloub::E_CURIOUS);
    g.m = M_IDLE, g.si = si, g.mini = true, g.clipT = 0, g.clipB = clipB;
    g.cx = cx, g.cy = cy, g.R = R;
    g.p.gaze = {-16, -12, -5}, g.p.gap = d.gap, g.p.l = d.r, g.p.r = d.l, g.p.mouth = 0;
    g.p.st = bloub::Stance();
    g.sx = g.sy = 1;
    float a = -7 * 0.0174533f;
    g.cs = cosf(a), g.sn = sinf(a), g.ox = cx, g.oy = cy;
    g.p.st.turn = -7;
    const float* shape = faceShape(si);
    for (int i = 0; i < BLOB_N; i++) {
        float t = i * 6.2831853f / BLOB_N;
        faceXf(g, shape[i] * cosf(t), shape[i] * sinf(t), g.px[i], g.py[i]);
    }
    int l = cx - (int)(R * 1.4f), tp = max(0, cy - (int)(R * 1.4f));
    g.body = {(int16_t)l, (int16_t)tp, (int16_t)(R * 2.8f), (int16_t)max(0, clipB - tp)};
    drawBlob(g);
}
void drawAsk()
{
    Ask& a = asks[0];
    layoutAsk(a);
    int si = srcIndex(a.src);
    uint32_t now = millis();
    char h[96];
    // 头部：谁想做什么；下面一行小字是项目名和排队的数量
    drawBadge(22, 25, si, 12);
    {  // "Claude 想用 Bash"：名字和工具名用无衬线粗体，中间的字用中文字体
        int ty = a.proj[0] || askCount > 1 ? 17 : 25, x = 42;
        const char* who = si ? "Codex" : "Claude";
        txt(who, x, ty + 1, F_N9, C_FG);
        x += txtW(who, F_N9) + 6;
        txt("想用", x, ty, F_CN, C_SUB);
        x += txtW("想用", F_CN) + 6;
        bool ascii = true;
        for (const char* q = a.title; *q; q++) ascii &= (uint8_t)*q < 0x80;
        const IFont* tf = ascii ? F_N9 : F_B;
        txt(fit(a.title, 218 - x, tf), x, ty + (ascii ? 1 : 0), tf, C_FG);
    }
    int sx = 42;
    if (a.proj[0]) {
        const char* p = fit(a.proj, askCount > 1 ? 104 : 176, F_S);
        txt(p, sx, 37, F_S, C_DIM);
        sx += txtW(p, F_S) + 10;
    }
    if (askCount > 1) {
        snprintf(h, sizeof(h), "还有 %d 条", askCount - 1);
        txt(h, sx, 37, F_S, C_SUB);
    }
    drawAskCountdown(a, now);
    // 命令：比底色亮一档的圆角区域，按词断行
    drawAskPeek(si, 244, 41, 20, 56);
    cv.fillSmoothRoundRect(8, 56, 304, 112, 16, C_CARD);
    drawWrappedWords(a.body, 22, 70, 276, 4, 22, F_CN, C_FG);
    // 按钮：主按钮实心，另外两个是低对比的胶囊
    drawAllowButton(a, now);
    const Rect d = askVis(rDeny), pc = askVis(rPc);
    cv.fillSmoothRoundRect(d.x, d.y, d.w, d.h, d.h / 2, C_CARD);
    txt("拒绝", d.x + d.w / 2, d.y + d.h / 2, F_B, rgb(255, 158, 148), middle_center);
    cv.fillSmoothRoundRect(pc.x, pc.y, pc.w, pc.h, pc.h / 2, C_CARD);
    txt("回电脑", pc.x + pc.w / 2, pc.y + pc.h / 2, F_CN, C_SUB, middle_center);
}

// 顶部滑下来的横幅。bannerKind：0 提示 1 完成 2 警告。脸上放在顶部小药丸下面，其他页面上顶替页眉
void drawBanner()
{
    uint32_t now = millis();
    if (now >= bannerUntil) return;
    const char* s = fit(banner, 248, F_CN);
    int w = txtW(s, F_CN) + 48, x = 160 - w / 2;
    uint32_t e = now - bannerAt, rest = bannerUntil - now;
    int y = view == V_FACE ? 34 : 0;
    if (e < 180) y -= (int)((180 - e) * (180 - e) * 70 / 32400);
    else if (rest < 150) y -= (int)((150 - rest) * 70 / 150);
    uint16_t c = bannerKind == 1 ? C_OK : bannerKind == 2 ? C_WARN : C_INFO;
    cv.fillSmoothRoundRect(x, y, w, 32, 16, rgb(50, 56, 76));
    cv.fillSmoothCircle(x + 17, y + 16, 9, c);
    if (bannerKind == 1) iconCheck(x + 17, y + 16, C_BG);
    else if (bannerKind == 2) iconBang(x + 17, y + 15, C_BG);
    else cv.fillSmoothCircle(x + 17, y + 16, 3, C_BG);
    txt(s, x + 33, y + 16, F_CN, C_FG);
}

// 页面切换的过渡：新画面从一侧（授权卡片从下方）滑进来，约 160 毫秒。过渡期间只是把画好的画布换个位置推出去
bool uiAnimating() { return transDir != 0 || holdStart || (bannerOn() && millis() - bannerAt < 200); }
void pushCanvas()
{
    int off = 0;
    uint32_t e = millis() - transAt;
    if (transDir && e < 160) {
        float k = 1.0f - e / 160.0f;
        off = (int)(k * k * (transDir == 2 ? 80 : 120));
    }
    if (!off) {
        transDir = 0;
        cv.pushSprite(0, 0);
    } else if (transDir == 2) {
        M5.Display.fillRect(0, 0, 320, off, C_BG);
        cv.pushSprite(0, off);
    } else {
        int dx = transDir * off;
        M5.Display.fillRect(dx > 0 ? 0 : 320 + dx, 0, off, 240, C_BG);
        cv.pushSprite(dx, 0);
    }
}
// force：不管有没有变化都整屏重画（截屏用）
void drawOta()
{
    int pct = otaState == 2 ? 100 : ota.size ? (int)((uint64_t)ota.got * 100 / ota.size) : 0;
    if (pct == ota.shownPct) return;
    ota.shownPct = pct;
    cv.fillScreen(C_BG);
    char b[24];
    snprintf(b, sizeof(b), "%d%%", pct);
    txt(otaState == 2 ? "升级完成，正在重启" : "正在升级", 160, 70, F_L, C_FG, middle_center);
    txt(b, 160, 118, F_N24, C_FG, middle_center);
    cv.fillSmoothRoundRect(40, 152, 240, 10, 5, C_TRACK);
    if (pct > 0) cv.fillSmoothRoundRect(40, 152, max(10, 240 * pct / 100), 10, 5, C_OK);
    txt("请不要断电，也不要拔掉电源线", 160, 196, F_S, C_SUB, middle_center);
    cv.pushSprite(0, 0);
}
void render(bool force = false)
{
    if (otaState == 1 || otaState == 2) {  // 升级时整屏只显示进度
        if (force) ota.shownPct = -1;
        drawOta();
        return;
    }
    static int prevKey = -1, prevSig = -1;
    static uint32_t lastFull = 0;
    uint32_t now = millis();
    int key = askCount > 0 ? 100 + askCount : (int)view + (view == V_SETTINGS ? wifiPage * 10 : 0);
    if (key != prevKey) {
        if (prevKey >= 0 && (key < 100 || prevKey < 100)) {
            transDir = key >= 100 ? 2 : prevKey >= 100 ? 0 : navDir ? navDir : key > prevKey ? 1 : -1;
            transAt = now;
        }
        prevKey = key;
        navDir = 0;
    }
    // 没有经过消息或触摸、自己会变的状态，凑成一个签名来发现变化
    bool face = askCount == 0 && view == V_FACE;
    int sig = key | (face ? (int)currentMood() << 8 : 0) | (int)voice << 12 | voiceTarget << 14 | (faceCaption() ? 1 : 0) << 15 | (bannerOn() ? 1 : 0) << 16 | (face ? srcActivity(0) << 17 | srcActivity(1) << 19 : 0);
    static int prevWifiSig = 0;
    int wsig = askCount == 0 && view == V_SETTINGS ? wifiSig() : 0;
    if (wsig != prevWifiSig) prevWifiSig = wsig, uiDirty = true;
    bool full = force || uiDirty || sig != prevSig || (!face && askCount == 0 && now - lastFull >= 3000);
    if (full) {
        uiDirty = false;
        prevSig = sig;
        lastFull = now;
        uint32_t t0 = micros();
        cv.fillScreen(C_BG);
        if (askCount > 0)
            drawAsk();
        else {
            switch (view) {
                case V_QUOTA: drawQuotaPage(); break;
                case V_CLAUDE: drawDetail(0); break;
                case V_CODEX: drawDetail(1); break;
                case V_SESSIONS: drawSessions(); break;
                case V_SETTINGS:
                    if (wifiPage) drawWifi();
                    else drawSettings();
                    break;
                default: drawFace();
            }
            if (view != V_FACE) drawBanner();
        }
        drawUs = micros() - t0;
        pushCanvas();
    } else if (transDir)
        pushCanvas();
    else if (askCount > 0)
        askFast();
    else if (face)
        faceFast();
    else if (bannerOn() && (now - bannerAt < 220 || bannerUntil - now < 170)) {  // 横幅滑入滑出
        const Box hb = {0, 0, 320, 34};
        boxClear(hb);
        drawBanner();
        boxPush(hb);
    }
}

// ---------------------------------------------------------------- 灯带 ----
void tickLeds()
{
    static uint32_t last = 0;
    static uint8_t prev[12][3];
    if (millis() - last < 80) return;
    last = millis();
    uint8_t c[12][3] = {};
    uint32_t t = millis();
    auto setAll = [&](int r, int g, int b) {
        for (auto& p : c) p[0] = r, p[1] = g, p[2] = b;
    };
    int breath = 6 + (int)(22 * (0.5f + 0.5f * sinf(t / 350.0f)));
    if (!cfg.leds) {
    } else if (askCount > 0)
        setAll(breath, breath * 2 / 3, 0);
    else if (voice == VS_LISTEN) {
        int n = constrain(voiceLevel / 1500, 1, 6);
        for (int i = 0; i < n; i++) c[i][0] = c[i][1] = c[i][2] = c[6 + i][0] = c[6 + i][1] = c[6 + i][2] = 20;
    } else if (voice == VS_THINK) {
        int k = (t / 120) % 6;
        c[k][0] = c[6 + k][0] = 20, c[k][2] = c[6 + k][2] = 28;
    } else if (inputId[0])
        setAll(0, breath / 3, breath);
    else if (millis() < happyUntil) {
        int k = (int)((3000 - (int32_t)(happyUntil - t)) / 80);
        for (int i = 0; i < 6; i++)
            if (i <= k) c[i][1] = c[6 + i][1] = 30;
    } else {
        for (int si = 0; si < 2; si++) {
            auto& q = quota[si];
            if (!q.have || q.n == 0) continue;
            int p = q.win[0].pct;
            int n = constrain((p * 6 + 99) / 100, p > 0 ? 1 : 0, 6);
            for (int i = 0; i < n; i++) {
                auto& px = c[si * 6 + i];
                if (q.stale || !online())
                    px[0] = px[1] = px[2] = 4;
                else if (p > 85)
                    px[0] = 28;
                else if (p >= 60)
                    px[0] = 22, px[1] = 14;
                else
                    px[1] = 18;
            }
        }
    }
    if (!memcmp(c, prev, sizeof(c))) return;
    memcpy(prev, c, sizeof(c));
    for (int i = 0; i < 12; i++) M5StackChan.setRgbColor(i, c[i][0], c[i][1], c[i][2]);
    M5StackChan.refreshRgb();
}

// ---------------------------------------------------------------- 输入 ----
void saveCfg()
{
    prefs.putUChar("bright", cfg.bright);
    prefs.putBool("leds", cfg.leds);
    prefs.putUChar("vol", cfg.vol);
    prefs.putBool("motion", cfg.motion);
    prefs.putBool("dnd", cfg.dnd);
    prefs.putUChar("wake", cfg.wake);
    prefs.putChar("wksens", wkSens);
}
// 唤醒词检测到了（wakeTask 置位）：和摸头开始一轮对话一样，但只做这一件事，
// 不确认提示、不碰授权卡片。屏幕暗着的话顺便点亮。
void tickWake()
{
    wakeUiBusy = view == V_SETTINGS && wifiPage;
    if (wkRecReady) {  // 调试录音录完了：一行 320 个采样发回去
        wkRecReady = false;
        static char line[940];
        for (int i = 0; i < wkRecLen; i += 320) {
            int n = min(320, wkRecLen - i);
            int pre = snprintf(line, sizeof(line), "{\"t\":\"pcm\",\"i\":%d,\"d\":\"", i);
            size_t out = 0;
            mbedtls_base64_encode((unsigned char*)line + pre, sizeof(line) - pre - 4, &out, (const unsigned char*)(wkRec + i), n * 2);
            memcpy(line + pre + out, "\"}", 2);
            replyWs = wkRecWs;
            replyLine(line, pre + out + 2);
            if ((i / 320) % 8 == 7) delay(4);
        }
        replyWs = wkRecWs;
        replyLine(line, snprintf(line, sizeof(line), "{\"t\":\"pcm\",\"end\":%d}", wkRecLen));
        replyWs = false;
        wkRecLen = wkRecPos = 0;
    }
    if (!wakeHit) return;
    wkHits++;
    const char* why = wkCountOnly ? "count" : !cfg.wake ? "off" : cfg.dnd ? "dnd" : voice != VS_IDLE ? "voice" : askCount > 0 ? "ask" : wakeUiBusy ? "ui" : !online() ? "offline" : nullptr;
    if (why) {
        wkBlocked++;
        wkBlockWhy = why;
    } else {
        lastTouchMs = millis();
        uiDirty = true;
        voiceStart();
        // 摸头的人会马上开口；用唤醒词的人要等提示音响过才说，这段时间里只有舵机抬头的声音。
        // bridge 会把它当成「说过话」，1 秒后就结束录音，所以开头这一小段不发真实声音。
        if (voice == VS_LISTEN) {
            wkStarted++;
            if (cfg.motion) voiceMuteUntil = millis() + 600;
        } else
            wkBlocked++, wkBlockWhy = "start";
    }
    wakeHit = false;
}
void applyBrightness(bool dim = false)
{
    static const uint8_t lv[] = {40, 90, 160, 255};
    M5.Display.setBrightness(dim ? 8 : lv[cfg.bright & 3]);
}
void answerAsk(const char* choice)
{
    if (askCount == 0) return;
    sendSimple("answer", asks[0].id, "choice", choice);
    if (!strcmp(choice, "allow")) facePlay(bloub::A_NOD);  // 回到脸时点一下头 / 摇摇头
    else if (!strcmp(choice, "deny")) facePlay(bloub::A_SHAKE);
    if (!strcmp(choice, "deny")) actShake();
    if (!strcmp(choice, "allow")) playTones({{1175, 80}});
    removeAsk(0);
    holdStart = 0;
}
void onTap(int x, int y)
{
    lastTouchMs = millis();
    if (askCount == 0 && view == V_SETTINGS && wifiPage == WP_KEYS) {  // 键盘自己管局部重画
        kbTap(x, y);
        return;
    }
    uiDirty = true;
    if (askCount > 0) {
        if (rDeny.hit(x, y)) answerAsk("deny");
        else if (rPc.hit(x, y)) answerAsk("pc");
        return;
    }
    switch (view) {
        case V_FACE:
            if (inputId[0]) {
                sendSimple("ack", inputId);
                inputId[0] = 0;
            } else if (x < 110 && y < 30) {
                if (voice == VS_IDLE) voiceTarget ^= 1;
            } else
                view = V_QUOTA;
            break;
        case V_CLAUDE:
        case V_CODEX:
            if (x > 225 && y > 200) {
                sendSimple("refresh", nullptr);
                showBanner("已请求刷新", 1500);
            }
            break;
        case V_SETTINGS: {
            if (wifiPage) {
                wifiTap(x, y);
                break;
            }
            int row = (y - 34) / 29;
            if (y < 34) break;
            if (row >= 6) {
                wifiOpen(WP_STATUS);
                break;
            }
            if (row == 5) cfg.wake = (cfg.wake + 1) % (WAKE_WORD_N + 1);
            if (row == 0) cfg.bright = (cfg.bright + 1) & 3, applyBrightness();
            if (row == 1) cfg.leds = !cfg.leds;
            if (row == 2) {
                if (x >= 232 && cfg.vol < 5) cfg.vol++;
                else if (x >= 140 && x < 232 && cfg.vol > 0) cfg.vol--;
                applyVol();
                if (cfg.vol && !cfg.dnd && voice == VS_IDLE) spkTake(420), M5.Speaker.tone(1000, 120);
            }
            if (row == 3) {
                cfg.motion = !cfg.motion;
                if (!cfg.motion) motionAbort();
            }
            if (row == 4) cfg.dnd = !cfg.dnd;
            saveCfg();
            if (row == 2 || row == 4) sendCfg();
            break;
        }
        default: break;
    }
}
void onSwipe(int dx)
{
    lastTouchMs = millis();
    uiDirty = true;
    if (askCount > 0) return;
    if (view == V_SETTINGS && wifiPage) {  // 子页面里不左右翻页；从左边往右滑算返回
        if (dx > 0 && wifiPage != WP_KEYS) wifiOpen(wifiPage == WP_STATUS ? WP_NONE : WP_STATUS);
        return;
    }
    navDir = dx < 0 ? 1 : -1;
    int v = (int)view + (dx < 0 ? 1 : -1);
    if (v < 0) v = V_COUNT - 1;
    if (v >= V_COUNT) v = 0;
    view = (View)v;
}
void pollTouch()
{
    auto t = M5.Touch.getDetail();
    static bool pressOnAsk = false;  // 这次按下时屏幕上是授权卡片
    if (t.wasPressed()) {
        lastTouchMs = millis();
        pressOnAsk = askCount > 0;
        holdStart = (askCount > 0 && asks[0].allow && rAllow.hit(t.x, t.y)) ? millis() : 0;
        if (askCount == 0 && view == V_SETTINGS && wifiPage == WP_KEYS) kbPress(t.x, t.y);
    }
    if (holdStart && t.isPressed()) {
        if (!rAllow.hit(t.x, t.y))
            holdStart = 0;
        else if (millis() - holdStart >= 600)
            answerAsk("allow");
    }
    if (t.wasReleased()) {
        holdStart = 0;
        if (pressOnAsk && askCount == 0) {  // 按住允许后卡片已关，抬手不能再算成点了后面的页面
            pressOnAsk = false, uiDirty = true;
            return;
        }
        pressOnAsk = false;
        int dx = t.x - t.base_x, dy = t.y - t.base_y;
        bool keys = askCount == 0 && view == V_SETTINGS && wifiPage == WP_KEYS;
        if (keys && abs(dx) < 24 && abs(dy) < 24)
            onTap(t.base_x, t.base_y);  // 键盘按"按下去的位置"算，手指抬起时的小滑动不影响
        else if (keys)
            kbPressed = -1, uiDirty = true;
        else if (abs(dx) > 50 && abs(dx) > abs(dy))
            onSwipe(dx);
        else if (abs(dy) > 40 && askCount == 0 && view == V_SETTINGS && wifiPage == WP_LIST) {  // 网络列表上下滑动翻页
            listTop = constrain(listTop + (dy < 0 ? 4 : -4), 0, max(0, netCount - 4));
            lastTouchMs = millis(), uiDirty = true;
        } else if (abs(dx) < 20 && abs(dy) < 20)
            onTap(t.x, t.y);
    }
}

// ---------------------------------------------------------------- 调试 ----
// lcd 为 true 时从屏幕面板读回实际显示的内容，否则读画布
void sendShot(bool lcd = false)
{
    static uint16_t row[320];
    static char ln[940];
    for (int y = 0; y < 240; y++) {
        if (lcd)
            M5.Display.readRect(0, y, 320, 1, (lgfx::rgb565_t*)row);
        else
            for (int x = 0; x < 320; x++) row[x] = cv.readPixel(x, y);
        int pre = snprintf(ln, sizeof(ln), "{\"t\":\"shot\",\"y\":%d,\"d\":\"", y);
        size_t out = 0;
        mbedtls_base64_encode((unsigned char*)ln + pre, sizeof(ln) - pre - 3, &out, (unsigned char*)row, sizeof(row));
        ln[pre + out] = '"', ln[pre + out + 1] = '}';
        replyLine(ln, pre + out + 2);
        if (replyWs && !wsUp) return;  // 发到一半连接断了
    }
    static const char END[] = "{\"t\":\"shot\",\"end\":1}";
    replyLine(END, sizeof(END) - 1);
}
void runDebug(JsonDocument& d)
{
    const char* c = d["cmd"] | "";
    JsonDocument r;
    r["t"] = "dbg";
    r["cmd"] = c;
    replyWs = !lineFromUsb;
    if (replyWs) {
        // Wi-Fi 上来的调试命令：能应答授权卡片、能改 Wi-Fi 或配对的一律不认，只认 USB。
        // hold 等于按住"允许"；keys / kbpress / wifipage 能在 Wi-Fi 子页面里输入和确认；
        // tap 在授权卡片显示时、或在 Wi-Fi 子页面里时同样拒绝。
        const char* err = !strcmp(c, "hold") || !strcmp(c, "keys") || !strcmp(c, "kbpress") || !strcmp(c, "wifipage") ? "usb-only"
                          : !strcmp(c, "tap") && (askCount > 0 || (view == V_SETTINGS && wifiPage))                    ? "usb-only"
                                                                                                                         : nullptr;
        if (err) {
            r["err"] = err;
            static char eb[96];
            replyLine(eb, serializeJson(r, eb, sizeof(eb)));
            replyWs = false;
            return;
        }
    }
    if (otaState && strcmp(c, "") && strcmp(c, "info") && strcmp(c, "shot") && strcmp(c, "lcdshot")) c = "info";  // 升级期间只许看，不许动
    if (!strcmp(c, "shot")) {
        render(true);
        sendShot();
        replyWs = false;
        return;
    } else if (!strcmp(c, "lcdshot")) {
        sendShot(true);
        replyWs = false;
        return;
    } else if (!strcmp(c, "tap"))
        onTap(d["x"] | 0, d["y"] | 0);
    else if (!strcmp(c, "hold")) {
        if (askCount > 0 && asks[0].allow) answerAsk("allow");
    } else if (!strcmp(c, "swipe"))
        onSwipe(d["dx"] | -100);
    else if (!strcmp(c, "head"))
        headTouched();
    else if (!strcmp(c, "mood"))  // 强制表情：0..9 对应 Mood，-1 恢复自动
        dbgMood = constrain(d["v"] | -1, -1, (int)M_SPEAK);
    else if (!strcmp(c, "wifipage")) {  // 直接进 Wi-Fi 子页面：v 0 关 1 状态 2 列表 3 键盘 4 忘记；pc / ws 强制显示某种状态（-1 恢复）
        int v = constrain(d["v"] | 1, 0, 4);
        dbgPc = constrain(d["pc"] | -1, -1, (int)PC_BUSY), dbgWs = constrain(d["ws"] | -1, -1, 4);
        view = V_SETTINGS, lastTouchMs = millis();
        if (v == WP_KEYS) {
            kbWipe();
            cp(kbSsid, sizeof(kbSsid), d["ssid"] | "TestNet");
            wifiPage = WP_KEYS, uiDirty = true;
        } else
            wifiOpen(v);
    } else if (!strcmp(c, "keys")) {  // 在键盘页上模拟手指依次点出 s 里的字符。回报只有长度和点按次数，不回显内容
        const char* str = d["s"] | "";
        int taps = 0, miss = 0;
        if (view == V_SETTINGS && wifiPage == WP_KEYS)
            for (; *str; str++) {
                int n = kbTypeChar(*str);
                taps += n, miss += n == 0;
            }
        r["taps"] = taps, r["miss"] = miss;
        lastTouchMs = millis(), uiDirty = true;
    } else if (!strcmp(c, "kbpress")) {  // 模拟手指按下还没抬起（看按键高亮，配合 lcdshot）
        if (view == V_SETTINGS && wifiPage == WP_KEYS) kbPress(d["x"] | 0, d["y"] | 0);
    } else if (!strcmp(c, "scan"))  // 屏幕这一侧发起扫描（不把结果发给电脑）
        startScan(false);
    else if (!strcmp(c, "act"))  // 播放一次性动作：1..10 对应 bloub::Action，dir 为 1 / -1
        facePlay(constrain(d["v"] | 1, 1, (int)bloub::A_COUNT - 1), (d["dir"] | 1) < 0 ? -1 : 1);
    else if (!strcmp(c, "fstep")) {  // 冻结脸的时钟并前进 v 毫秒，用来逐帧截屏；v<0 解冻
        int v = d["v"] | -1;
        dbgFaceMs = v < 0 ? -1 : (dbgFaceMs < 0 ? (int32_t)(millis() & 0x3fffffff) : dbgFaceMs) + v;
    }
    else if (!strcmp(c, "level"))  // 假的音量，用来看嘴和音量柱
        voiceLevel = constrain(d["v"] | 0, 0, 32767);
    else if (!strcmp(c, "holdpv"))  // 预览"按住允许"的进度（毫秒），3 秒后自动消失
        holdPreviewMs = constrain(d["v"] | 300, 0, 600), holdPreviewUntil = millis() + 3000;
    else if (!strcmp(c, "bench")) {  // 各类绘图操作的单项耗时（微秒）
        auto tm = [&](const char* k, std::function<void()> f) {
            uint32_t t0 = micros();
            f();
            r[k] = micros() - t0;
        };
        tm("fill", [] { cv.fillScreen(C_BG); });
        tm("card", [] { cv.fillSmoothRoundRect(6, 34, 308, 98, 10, C_CARD); });
        tm("cn16", [] { txt("没有活动的会话", 10, 50, F_CN, C_FG); });
        tm("cn14", [] { txt("没有活动的会话", 10, 70, F_S, C_FG); });
        tm("cn24", [] { txt("允许", 10, 100, F_L, C_FG); });
        tm("w16", [] { txtW("没有活动的会话", F_CN); });
        tm("asc16", [] { txt("npm run build", 10, 120, F_CN, C_FG); });
        tm("n9", [] { txt("Claude 72%", 10, 140, F_N9, C_FG); });
        tm("n24", [] { txt("72", 10, 170, F_N24, C_FG); });
        tm("eye", [] { cv.fillSmoothRoundRect(200, 100, 34, 46, 17, C_EYE); });
        tm("lid", [] { cv.drawWideLine(180, 90, 250, 96, 22, C_BG); });
        tm("smile", [] { arcStroke(160, 136, 30, 48, 132, 3.0f, C_EYE); });
        tm("ring", [] { arcStroke(76, 116, 50, 0, 360, 5.5f, C_TRACK); });
        tm("farc", [] { cv.fillArc(76, 116, 56, 45, 0, 360, C_TRACK); });
        tm("badge", [] { drawBadge(20, 20, 0, 9); });
        tm("circ", [] { cv.fillSmoothCircle(40, 20, 9, C_OK); });
        tm("bar", [] { drawBar(72, 60, 170, 10, 50, false); });
        tm("status", [] { drawStatusBar(); });
        tm("push", [] { cv.pushSprite(0, 0); });
    } else if (!strcmp(c, "view"))
        view = (View)constrain(d["v"] | 0, 0, V_COUNT - 1), lastTouchMs = millis();
    else if (!strcmp(c, "move")) {
        M5StackChan.Motion.move(constrain(d["x"] | 0, -600, 600), constrain(d["y"] | 200, 50, 700), d["speed"] | 300);
        torqueOffAt = millis() + 2500;
    } else if (!strcmp(c, "mic")) {
        // 录 1.5 秒，报告峰值
        micStart();
        int peak = 0;
        uint32_t t0 = millis();
        while (millis() - t0 < 1500)
            if (M5.Mic.record(micBuf[0], MIC_N, 16000))
                for (int i = 0; i < MIC_N; i++) peak = max(peak, abs((int)micBuf[1][i])), micBuf[1][i] = micBuf[0][i];
        micStop();
        r["peak"] = peak;
    } else if (!strcmp(c, "vol")) {
        gVol = constrain(d["v"] | 160, 0, 255);
        M5.Speaker.setVolume(cfg.sound ? gVol : 0);
    } else if (!strcmp(c, "prebuf")) {
        gPrebuf = constrain(d["v"] | 4000, 0, 16000);
    } else if (!strcmp(c, "vstate")) {
        // 强制语音状态（不开麦克风），用于单独测试下行播放
        voice = (VoiceState)constrain(d["v"] | 0, 0, 3);
        voiceHadSpeech = false;
    } else if (!strcmp(c, "beep"))
        spkTake(600), M5.Speaker.tone(1000, 300);
    else if (!strcmp(c, "wake")) {
        // v 选唤醒词（0 关，1..，存盘）；sens 灵敏度 -10..20（门限降低百分之几，存盘）；
        // 以下重启后复位：mask 开关两个模型、gain 软件增益、count 只计数不开始对话、reset 清计数
        if (!d["v"].isNull()) cfg.wake = constrain(d["v"] | 0, 0, WAKE_WORD_N), saveCfg();
        if (!d["sens"].isNull()) wkSens = constrain(d["sens"] | 0, -10, 20), wkSensDirty = true, saveCfg();
        if (!d["mask"].isNull()) wkMask = constrain(d["mask"] | 3, 1, 3);
        if (!d["gain"].isNull()) wkGain = constrain(d["gain"] | 1, 1, 16);
        if (!d["count"].isNull()) wkCountOnly = d["count"] | false;
        if (d["reset"] | false) wkFrames = wkUsSum = wkUsMax = wkHits = wkSwitches = wkSwitchUsMax = wkDet[0] = wkDet[1] = wkStarted = wkBlocked = wkClip = 0, wkBlockWhy = "";
    } else if (!strcmp(c, "wakerec")) {  // 把接下来 s 秒（1..6）喂给检测器的声音录下来，录完以 {"t":"pcm"} 行发回
        int n = constrain(d["s"] | 3, 1, 6) * 16000;
        if (!wkRec) wkRec = (int16_t*)heap_caps_malloc(6 * 16000 * 2, MALLOC_CAP_SPIRAM);
        if (wkRec && !wkRecLen) wkRecPos = 0, wkRecLen = n, wkRecWs = replyWs;
        r["rec"] = wkRec ? n : 0;
    } else if (!strcmp(c, "wakehit"))  // 假装听到了唤醒词
        wakeHit = true;
    auto ang = M5StackChan.Motion.getCurrentAngles();
    float ax = 0, ay = 0, az = 0;
    M5.Imu.getAccel(&ax, &ay, &az);
    auto& in = M5StackChan.TouchSensor.getIntensities();
    r["fw"] = FW_VERSION;
    r["board"] = (int)M5.getBoard();
    r["heap"] = ESP.getFreeHeap();
    r["psram"] = ESP.getFreePsram();
    r["batV"] = M5StackChan.getBatteryVoltage();
    r["batA"] = M5StackChan.getBatteryCurrent();
    r["chg"] = (int)M5.Power.isCharging();
    r["vbus"] = M5.Power.getVBUSVoltage();
    r["plug"] = Serial.isPlugged();
    r["sx"] = ang.x;
    r["sy"] = ang.y;
    r["ax"] = ax, r["ay"] = ay, r["az"] = az;
    r["head"][0] = in[0], r["head"][1] = in[1], r["head"][2] = in[2];
    r["view"] = (int)view;
    r["asks"] = askCount;
    r["voice"] = (int)voice;
    {
        JsonObject w = r["wake"].to<JsonObject>();
        w["cfg"] = cfg.wake;
        w["mic"] = (int)micOwner;  // 0 喇叭 1 唤醒检测在听 2 对话在录
        w["err"] = wkErr;
        w["frames"] = wkFrames;
        w["us"] = wkFrames ? wkUsSum / wkFrames : 0;
        w["usMax"] = wkUsMax;
        w["det"].add(wkDet[0]);  // 检测器判中的次数，按模型
        w["det"].add(wkDet[1]);
        w["hits"] = wkHits;  // 主循环收到的
        w["started"] = wkStarted;  // 真的开始了对话
        w["blocked"] = wkBlocked;  // 被条件挡掉
        if (wkBlockWhy[0]) w["why"] = wkBlockWhy;
        w["pk"] = wkPeakMax;  // 上次读取以来的最大值（已乘增益）
        wkPeakMax = 0;
        w["clip"] = wkClip;
        w["gain"] = wkGain;
        w["sens"] = wkSens;
        w["mask"] = wkMask;
        if (wkCountOnly) w["countOnly"] = true;
        for (int m = 0; m < 2; m++)
            if (wkData[m]) w["thr"].add(wkNet[m]->get_det_threshold(wkData[m], 1));
        w["sw"] = wkSwitches;
        w["loopMax"] = loopGapMax;
        loopGapMax = 0;
    }
    r["online"] = online();
    r["vol"] = cfg.vol;
    r["usb"] = usbActive();
    {
        JsonObject o = r["usbd"].to<JsonObject>();
        o["gl"] = usbDiag.glitches, o["maxGone"] = usbDiag.maxGoneMs, o["jobs"] = usbDiag.jobs;
        if (usbDiag.jobs) o["at"] = usbDiag.jobAtMs, o["rxAge"] = usbDiag.jobRxAge, o["gone"] = usbDiag.jobGoneMs, o["plug"] = usbDiag.jobPlug;
    }
    r["wifi"] = (int)WiFi.status();
    r["ws"] = wsUp;
    {  // Wi-Fi 与配对的状态。不含密码和密钥
        static const char* const WSN[] = {"none", "connecting", "up", "badpass", "noap"};
        static const char* const PCN[] = {"idle", "search", "pairing", "rejected", "timeout", "localonly", "busy"};
        r["wst"] = WSN[wifiUiState()];
        r["pc"] = PCN[pcUiState()];
        r["pairing"] = pairUp;
        r["haveKey"] = wcfg.key[0] != 0 && !keyBad;
        r["scan"] = scanState;
        r["nets"] = netCount;
        r["netsLen"] = netsLineLen;
        r["wpage"] = wifiPage;
        r["kbLen"] = kbLen;
        r["kbLayer"] = kbLayer;
    }
    r["prox"] = proxRaw;
    r["ur"] = urCount;
    r["urFirst"] = urFirstMs;
    r["urLast"] = urLastMs;
    r["rus"] = renderUs;
    r["dus"] = drawUs;
    for (uint32_t v : faceUs) r["fus"].add(v);
    {
        JsonObject o = r["ota"].to<JsonObject>();
        const esp_partition_t* run = esp_ota_get_running_partition();
        o["part"] = run ? run->label : "?";
        o["state"] = otaState;
        if (otaPendingVerify) o["pending"] = true;
        if (otaState) o["got"] = ota.got, o["size"] = ota.size;
    }
    r["ms"] = millis();
    static char rb[1280];  // info 这一行比较长，单独用大一点的缓冲
    replyLine(rb, serializeJson(r, rb, sizeof(rb)));
    replyWs = false;
}

}  // namespace

// Arduino 核心默认一启动就把新固件标成"已确认"。这里改成等连上电脑再确认（见 tickOta），否则回滚形同虚设。
extern "C" bool verifyRollbackLater() { return true; }

void setup()
{
    Serial.setRxBufferSize(16384);
    Serial.setTxBufferSize(4096);
    Serial.begin(115200);
    M5StackChan.begin();
    M5StackChan.Motion.setTorqueEnabled(false);
    M5StackChan.showRgbColor(0, 0, 0);

    {
        esp_ota_img_states_t st;
        const esp_partition_t* run = esp_ota_get_running_partition();
        otaPendingVerify = run && esp_ota_get_state_partition(run, &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY;
    }
    prefs.begin("agent", false);
    cfg.bright = prefs.getUChar("bright", 2) & 3;
    cfg.leds = prefs.getBool("leds", true);
    cfg.vol = prefs.getUChar("vol", 4);
    cfg.motion = prefs.getBool("motion", true);
    cfg.dnd = prefs.getBool("dnd", false);
    cfg.wake = min<uint8_t>(prefs.getUChar("wake", 1), WAKE_WORD_N);
    wkSens = constrain(prefs.getChar("wksens", WAKE_SENS_DEFAULT), -10, 20);
    applyBrightness();
    applyVol();
    prefs.getString("wssid", wcfg.ssid, sizeof(wcfg.ssid));
    prefs.getString("wpass", wcfg.pass, sizeof(wcfg.pass));
    prefs.getString("whost", wcfg.host, sizeof(wcfg.host));
    prefs.getString("wkey", wcfg.key, sizeof(wcfg.key));
    wcfg.port = prefs.getUShort("wport", 8765);
    WiFi.onEvent([](arduino_event_id_t e, arduino_event_info_t info) {
        if (e == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) wifiFailReason = info.wifi_sta_disconnected.reason;
    });
    if (wcfg.ssid[0]) {
        wifiLastBegin = millis();
        WiFi.mode(WIFI_STA);
        WiFi.setAutoReconnect(true);
        WiFi.begin(wcfg.ssid, wcfg.pass);
    }

    for (auto& b : micBuf) b = (int16_t*)heap_caps_malloc(MIC_N * 2, MALLOC_CAP_DEFAULT);
    ring = (int16_t*)heap_caps_malloc(RING * 2, MALLOC_CAP_SPIRAM);
    audioMx = xSemaphoreCreateMutex();
    xTaskCreatePinnedToCore(audioTask, "audio", 4096, nullptr, 5, nullptr, 0);
    xTaskCreatePinnedToCore(wakeTask, "wake", 8192, nullptr, 3, nullptr, 0);

    cv.setPsram(true);
    cv.setColorDepth(16);
    cv.createSprite(320, 240);
    lastTouchMs = millis();
    render();
    sendHello();
}

void loop()
{
    M5StackChan.update();
    pollSerial();
    tickNet();
    tickOta();
    tickProx();
    powerState();
    if (!otaState) pollTouch();  // 升级期间不理触摸
    tickVoice();
    tickWake();
    {
        static uint32_t lastLoop = 0;
        uint32_t now = millis();
        if (lastLoop && now - lastLoop > loopGapMax) loopGapMax = now - lastLoop;
        lastLoop = now;
    }

    auto& ts = M5StackChan.TouchSensor;
    if (ts.wasClicked() && !otaState) headTouched();

    // 授权超时：本地收起，bridge 那边会自行回电脑处理
    while (askCount > 0 && (int32_t)(asks[0].deadline - millis()) < -1500) removeAsk(0);

    // 被拿起或碰撞时松开舵机
    static uint32_t lastImu = 0;
    if (millis() - lastImu > 100) {
        lastImu = millis();
        float ax = 0, ay = 0, az = 0;
        if (M5.Imu.getAccel(&ax, &ay, &az)) {
            float g = sqrtf(ax * ax + ay * ay + az * az);
            if (fabsf(g - 1.0f) > 0.6f && motionI >= motionN) {
                motionAbort();
                motionPausedUntil = millis() + 5000;
            }
        }
    }

    if (!everRx && millis() - lastHelloTx > 5000) sendHello();
    if (view != V_SETTINGS && wifiPage) wifiOpen(WP_NONE);
    bool inWifi = view == V_SETTINGS && wifiPage;  // Wi-Fi 子页面里不按 10 秒回脸；3 分钟没人碰才回，等配对时一直留着
    if (inWifi && pcState != PC_PAIRING && millis() - lastTouchMs > 180000) wifiOpen(WP_NONE), inWifi = false;
    if (view != V_FACE && askCount == 0 && !inWifi && millis() - lastTouchMs > 10000) view = V_FACE;

    tickTones();
    tickMotion();
    tickLeds();

    static uint32_t lastRender = 0;
    static bool dimmed = false;
    bool busy = voice == VS_LISTEN || voice == VS_SPEAK;
    if (millis() - lastRender >= (busy ? 100u : uiAnimating() ? 20u : 50u)) {
        lastRender = millis();
        bool quiet = millis() - lastTouchMs > 120000 && millis() - lastNearMs > 20000 && askCount == 0 && voice == VS_IDLE && !inputId[0];
        if (quiet != dimmed) applyBrightness(dimmed = quiet);
        uint32_t r0 = micros();
        render();
        renderUs = micros() - r0;
    }
    delay(busy ? 1 : 5);
}
