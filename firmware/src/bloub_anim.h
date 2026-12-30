// 脸的动画编排：AwA.Bloub（https://github.com/AwAUI/AwA.Bloub，上游 meowsora/bloub，MIT 许可）的精简 C++ 移植。
// 持续状态、一次性动作的关键帧数值、缓动曲线、表情的眼形参数都取自它的
// BuiltInStates.cs / BuiltInActions.cs / BloubExpressions.cs / PoseFrame.cs；许可全文见 firmware/THIRD_PARTY_NOTICES.md。
// 这里只算"姿态"（身体的位移 / 转动 / 挤压 / 缩放、视线、两只眼睛的形状），不管怎么画。
// 和原版的差别：没有做眼睛在球面上的透视投影和 Oval 参数；多了一个原版没有的 S_DIZZY 状态和说话时的嘴。
#pragma once
#include <math.h>

namespace bloub {

struct Eye {
    float w, h, tilt, bend, dy;  // 以身体参考半径为 1；tilt 度；bend 正数向上拱（笑眼）
};
struct Gaze {
    float yaw, pitch, roll;  // 度；pitch 正数向上看
};
struct Stance {
    float x = 0, y = 0, turn = 0, squash = 0, scale = 1, ground = 0;
};
struct Pose {
    Gaze gaze;
    float gap;
    Eye l, r;
    Stance st;
    float mouth;  // 0..1，只有说话时张开
};
enum State { S_IDLE, S_LISTEN, S_THINK, S_WORK, S_SPEAK, S_SLEEP, S_DIZZY, S_COUNT };
enum Action { A_NONE, A_NOD, A_SHAKE, A_TILT, A_GLANCE, A_STARTLE, A_HOP, A_LAUGH, A_WINK, A_PEEK, A_STRETCH, A_COUNT };
enum Expr { E_NATURAL, E_FOCUS, E_CURIOUS, E_UNSURE, E_SMILE, E_SURPRISE, E_CONCERN, E_FIRM, E_DROWSY, E_COUNT };
enum Closure { C_BLINK, C_WINK, C_REACH, C_GRIN, C_PEEK };

inline float clamp01(float v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
inline float lerp(float a, float b, float t) { return a + (b - a) * t; }
inline float ramp(float t, float s, float e) { return e <= s ? (t >= s ? 1.0f : 0.0f) : clamp01((t - s) / (e - s)); }
inline float ease(float t, float s, float e)
{
    float u = ramp(t, s, e), x = u < 1 - u ? u : 1 - u;
    float rise = x * x * x * (10.0f + x * (6.0f * x - 15.0f));
    return u <= 0.5f ? rise : 1.0f - rise;
}
inline float pulse(float t, float s, float p, float r, float e) { return ease(t, s, p) * (1.0f - ease(t, r, e)); }
inline Eye blendEye(const Eye& a, const Eye& b, float t)
{
    return {lerp(a.w, b.w, t), lerp(a.h, b.h, t), lerp(a.tilt, b.tilt, t), lerp(a.bend, b.bend, t), lerp(a.dy, b.dy, t)};
}
inline Pose blendPose(const Pose& a, const Pose& b, float t)
{
    Pose o;
    o.gaze = {lerp(a.gaze.yaw, b.gaze.yaw, t), lerp(a.gaze.pitch, b.gaze.pitch, t), lerp(a.gaze.roll, b.gaze.roll, t)};
    o.gap = lerp(a.gap, b.gap, t);
    o.l = blendEye(a.l, b.l, t);
    o.r = blendEye(a.r, b.r, t);
    o.st.x = lerp(a.st.x, b.st.x, t), o.st.y = lerp(a.st.y, b.st.y, t), o.st.turn = lerp(a.st.turn, b.st.turn, t);
    o.st.squash = lerp(a.st.squash, b.st.squash, t), o.st.scale = lerp(a.st.scale, b.st.scale, t), o.st.ground = lerp(a.st.ground, b.st.ground, t);
    o.mouth = lerp(a.mouth, b.mouth, t);
    return o;
}

// 九种表情：视线、眼距、左右眼
struct ExprDef {
    Gaze gaze;
    float gap;
    Eye l, r;
};
inline const ExprDef& exprDef(Expr e)
{
    static const ExprDef T[E_COUNT] = {
        {{12, 8, -4}, 0.535f, {0.216f, 0.453f, 0, 0, 0}, {0.216f, 0.453f, 0, 0, 0}},                    // Natural
        {{0, -5, 0}, 0.45f, {0.245f, 0.218f, 0, 0, 0.005f}, {0.245f, 0.218f, 0, 0, 0.005f}},            // Focus
        {{11, 11, -7}, 0.605f, {0.366f, 0.51f, 0, 0, 0}, {0.195f, 0.245f, 0, 0, -0.055f}},              // Curious
        {{-5, 0, 3}, 0.584f, {0.397f, 0.142f, -18, 0, -0.109f}, {0.244f, 0.382f, 0, 0, 0.058f}},        // Unsure
        {{0, 3, 0}, 0.674f, {0.478f, 0.134f, 0, 0.108f, -0.072f}, {0.478f, 0.134f, 0, 0.108f, -0.072f}},  // Smile
        {{0, 3, 0}, 0.762f, {0.422f, 0.422f, 0, 0, 0.04f}, {0.422f, 0.422f, 0, 0, 0.04f}},              // Surprise
        {{0, -12, 0}, 0.588f, {0.42f, 0.15f, -34, -0.022f, 0.06f}, {0.42f, 0.15f, 34, -0.022f, 0.06f}},  // Concern
        {{0, 1, 0}, 0.732f, {0.422f, 0.16f, 33, 0, 0.03f}, {0.422f, 0.16f, -33, 0, 0.03f}},             // Firm
        {{-5, -10, 5}, 0.644f, {0.42f, 0.144f, 0, -0.05f, 0.115f}, {0.42f, 0.144f, 0, -0.05f, 0.115f}},  // Drowsy
    };
    return T[e];
}

struct Move {
    float x = 0, y = 0, turn = 0, squash = 0, scale = 1, ground = NAN;
    bool plant = false;
};
// 一帧的工作台：状态和动作的处理函数在上面改视线、眼睛和身体
struct Frame {
    float progress = 0, duration = 1, elapsed = 0, level = 0;
    Expr expr = E_NATURAL;
    Gaze gaze{};
    float gap = 0;
    Eye l{}, r{};
    Stance st, base;
    bool action = false;
    float takeover = 0, strength = 1, displacement = 0, keep = 1;
    int dir = 1;

    float bump(float s, float p, float r_, float e) const { return pulse(progress, s, p, r_, e); }
    float wave(float phase = 0, float cycles = 1) const { return (1.0f - cosf(6.2831853f * (cycles * progress + phase))) * 0.5f; }
    float blink(float peak, float dur, float period = 0) const
    {
        if (period <= 0) period = duration;
        float clock = fmodf(elapsed, period), start = peak - 0.36f * dur;
        return pulse(clock, start, peak, peak + 0.09f * dur, peak + 0.64f * dur);
    }
    void beginAction(const Stance& b, float tk)
    {
        action = true, base = b, st = b, takeover = tk;
        strength = bump(0.0f, 0.23f, 0.64f, 1.0f);
        displacement = takeover * strength, keep = 1.0f - displacement;
    }
    void move(const Move& m)
    {
        if (m.plant && progress == 0) return;
        float gw = action ? takeover : 1.0f, gt = isnan(m.ground) ? base.ground : m.ground;
        Stance o;
        o.x = m.x + base.x * keep;
        o.y = m.y + base.y * keep;
        o.turn = m.turn + base.turn * keep;
        o.squash = m.squash + base.squash * keep;
        o.scale = m.scale * lerp(base.scale, 1.0f, displacement);
        o.ground = m.plant ? 1.0f : lerp(base.ground, gt, gw * strength);
        st = o;
    }
    void aim(float yaw, float pitch, float weight = 1.0f, float roll = NAN)
    {
        if (isnan(roll)) roll = gaze.roll;
        gaze = {lerp(gaze.yaw, yaw, weight), lerp(gaze.pitch, pitch, weight), lerp(gaze.roll, roll, weight)};
    }
    void liftEyes(float amount, float widen = 0)
    {
        for (Eye* e : {&l, &r}) {
            if (expr == E_SMILE)
                e->bend *= 1.0f + 0.08f * amount, e->w *= 1.0f + 0.06f * amount;
            else {
                bool round = expr == E_SURPRISE;
                e->w *= 1.0f + (round ? 0.14f : widen) * amount;
                e->h *= 1.0f + (round ? 0.14f : 0.22f) * amount;
            }
        }
        gap += 0.035f * amount;
    }
    Eye closedEye(const Eye& s, int idx, Closure mode) const
    {
        if (mode == C_WINK) {
            if (expr == E_SMILE || expr == E_DROWSY || expr == E_UNSURE) return {0.29f, 0.086f, idx == 0 ? 5.0f : -5.0f, 0.012f, s.dy + 0.052f};
            return {0.404f, 0.1f, idx == 0 ? 8.0f : -8.0f, 0.071f, 0.044f};
        }
        if (mode == C_REACH) return {0.405f, 0.105f, 0, -0.028f, 0.021f};
        if (mode == C_GRIN) return {0.411f, 0.11f, 0, 0.083f, 0.007f};
        if (mode == C_PEEK) return {0.336f, 0.096f, 0, -0.026f, 0.04f};
        if (expr == E_SMILE) return {s.w * 0.94f, s.h * 0.94f, s.tilt, s.bend * 0.89f, s.dy};
        if (expr == E_DROWSY) return {0.417f, 0.108f, 0, -0.08f, s.dy + 0.019f};
        return {fmaxf(0.283f, s.w * 0.98f), 0.092f, s.tilt * 0.22f, 0, s.dy};
    }
    void shut(float amount, int which = -1, Closure mode = C_BLINK)
    {
        if (amount <= 0) return;
        if (amount > 1) amount = 1;
        if (which == -1 || which == 0) l = blendEye(l, closedEye(l, 0, mode), amount);
        if (which == -1 || which == 1) r = blendEye(r, closedEye(r, 1, mode), amount);
    }
    void rest()
    {
        l = r = {0.433f, 0.106f, 0, -0.097f, 0.018f};
        gap = 0.582f;
    }
};

struct ClipInfo {
    float duration, morph, takeover;
};
inline const ClipInfo& stateInfo(State s)
{
    static const ClipInfo T[S_COUNT] = {{7.6f, 0.3f, 0}, {4.8f, 0.26f, 0}, {5.6f, 0.32f, 0}, {3.2f, 0.36f, 0}, {5.2f, 0.32f, 0}, {4.4f, 0.46f, 0}, {2.6f, 0.4f, 0}};
    return T[s];
}
inline const ClipInfo& actionInfo(Action a)
{
    static const ClipInfo T[A_COUNT] = {{0, 0, 0},           {0.62f, 0.235f, 0.12f}, {0.96f, 0.27f, 0.46f}, {1.08f, 0.27f, 0.2f},
                                        {0.74f, 0.305f, 0.33f}, {0.7f, 0.29f, 0.76f},   {0.86f, 0.21f, 0.82f}, {1.05f, 0.24f, 0.51f},
                                        {0.48f, 0.18f, 0.0f},   {1.46f, 0.24f, 0.66f},  {1.96f, 0.28f, 0.86f}};
    return T[a];
}

// ---- 六个持续状态（循环）----
inline void runState(State s, Frame& f)
{
    float p = f.progress;
    switch (s) {
        case S_IDLE: {
            float breath = 0.62f * f.wave(0, 2) + 0.38f * f.wave(0, 3);
            float drift = f.bump(0.12f, 0.19f, 0.337f, 0.43f) - f.bump(0.635f, 0.68f, 0.81f, 0.93f);
            Move m;
            m.x = 0.012f * drift, m.turn = 0.93f * drift, m.squash = -0.019f * breath, m.ground = 1;
            f.move(m);
            f.aim(f.gaze.yaw + 4.5f * drift, f.gaze.pitch + 1.7f * breath);
            f.shut(f.blink(1.86f, 0.157f) + f.blink(5.93f, 0.205f));
            break;
        }
        case S_LISTEN: {
            float volume = f.level, breath = f.wave(0, 2);
            f.aim(-4.5f - 3.5f * volume, 1.0f + 0.95f * breath, 0.96f, 1.5f);
            f.liftEyes(0.42f + 0.31f * volume);
            Move m;
            m.x = -0.043f - 0.037f * volume, m.y = 0.009f * volume, m.turn = -5.1f - 3.6f * volume;
            m.squash = 0.024f * volume - 0.013f * breath, m.scale = 1.054f + 0.032f * volume;
            f.move(m);
            f.shut(f.blink(1.94f, 0.148f) * (1.0f - volume));
            break;
        }
        case S_THINK: {
            float gz = f.bump(0.31f, 0.394f, 0.675f, 0.797f), head = f.bump(0.325f, 0.459f, 0.691f, 0.867f);
            float dip = f.bump(0.47f, 0.61f, 0.69f, 0.755f), breath = f.wave(0.05f, 2);
            f.aim(-21.0f + 40.0f * gz, 24.0f + 3.0f * breath - 6.0f * dip, 0.94f, -3.0f + 6.0f * gz);
            Move m;
            m.x = -0.05f + 0.094f * head, m.y = -0.036f * breath, m.turn = -6.2f + 13.4f * head, m.squash = -0.012f * breath;
            f.move(m);
            f.shut(f.blink(1.69f, 0.172f) + f.blink(4.34f, 0.163f));
            break;
        }
        case S_WORK: {  // 像在一行一行读
            float first = 0.54f * ease(p, 0.085f, 0.165f) + 0.46f * ease(p, 0.241f, 0.321f) - ease(p, 0.376f, 0.444f);
            float second = 0.63f * ease(p, 0.524f, 0.594f) + 0.29f * ease(p, 0.684f, 0.747f) - 0.92f * ease(p, 0.809f, 0.886f);
            float drop = f.bump(0.38f, 0.457f, 0.783f, 0.864f);
            float scan = f.bump(0.109f, 0.35f, 0.36f, 0.526f) + f.bump(0.53f, 0.756f, 0.8f, 0.967f);
            f.aim(-18.0f + 36.0f * (first + second), -13.0f - 8.0f * drop, 0.96f, 0.0f);
            Move m;
            m.x = -0.032f + 0.075f * scan, m.y = 0.011f * drop, m.turn = -1.8f + 3.9f * scan, m.squash = 0.047f + 0.022f * drop, m.ground = 1;
            f.move(m);
            f.shut(f.blink(2.96f, 0.145f));
            break;
        }
        case S_SPEAK: {  // 跟着音量律动
            float level = f.level;
            f.aim(2.2f * level, 2.0f + 4.0f * level, 0.94f, 0.0f);
            f.liftEyes(0.21f * level);
            f.shut((1.0f - level) * f.blink(4.02f, 0.18f, 6.4f));
            Move m;
            m.x = 0.032f * level, m.turn = 0.46f * level + 1.55f * level, m.squash = -0.009f * level, m.scale = 1.0f + 0.026f * level, m.ground = 1;
            f.move(m);
            break;
        }
        case S_SLEEP: {
            float breath = ease(p, 0.0f, 0.415f) - ease(p, 0.415f, 1.0f), sway = sinf(6.2831853f * p);
            f.rest();
            f.aim(-4.0f, -13.0f + 1.5f * breath, 1.0f, 1.0f);
            Move m;
            m.x = -0.044f, m.turn = -9.5f + 1.4f * sway, m.squash = 0.142f - 0.059f * breath, m.ground = 1;
            f.move(m);
            break;
        }
        case S_DIZZY: {  // 原版没有：晕头转向，身体画圈、视线打转
            float a = 6.2831853f * p;
            f.aim(20.0f * cosf(a), 12.0f * sinf(a), 1.0f, 6.0f * sinf(a));
            Move m;
            m.x = 0.05f * sinf(a), m.turn = 8.0f * sinf(a), m.squash = 0.03f * cosf(2 * a), m.ground = 1;
            f.move(m);
            break;
        }
        default: break;
    }
}

// ---- 十个一次性动作（叠加在持续状态上）----
inline float shakeSwing(float p)
{
    return pulse(p, 0.0f, 0.154f, 0.154f, 0.3f) - 0.87f * pulse(p, 0.195f, 0.37f, 0.37f, 0.508f) + 0.51f * pulse(p, 0.366f, 0.553f, 0.553f, 0.715f) -
           0.26f * pulse(p, 0.563f, 0.748f, 0.748f, 0.95f);
}
inline void runAction(Action a, Frame& f)
{
    float p = f.progress;
    Move m;
    switch (a) {
        case A_NOD: {
            float dip = f.bump(0.083f, 0.351f, 0.412f, 0.79f), gdip = f.bump(0.016f, 0.32f, 0.37f, 0.74f);
            float ant = f.bump(0.0f, 0.105f, 0.105f, 0.21f), settle = f.bump(0.611f, 0.786f, 0.786f, 1.0f);
            f.aim(f.gaze.yaw, f.gaze.pitch + 4.0f * ant - 22.0f * gdip + 3.0f * settle);
            m.turn = f.expr == E_SMILE ? 2.1f * f.bump(0.06f, 0.32f, 0.5f, 0.91f) : 0.0f;
            m.squash = 0.114f * dip - 0.013f * ant - 0.019f * settle, m.plant = true;
            f.move(m);
            break;
        }
        case A_SHAKE: {
            float head = f.dir * shakeSwing(p), gz = f.dir * shakeSwing(p + 0.023f * sinf(3.1415927f * p));
            float hold = f.bump(0.0f, 0.14f, 0.77f, 1.0f);
            f.aim(f.gaze.yaw * (1.0f - 0.72f * hold) + 19.0f * gz, f.gaze.pitch - 3.0f * hold - (f.expr == E_CONCERN ? 6.0f * hold : 0.0f));
            m.x = 0.082f * head, m.turn = 5.25f * head, m.squash = 0.024f * hold, m.plant = true;
            f.move(m);
            break;
        }
        case A_TILT: {
            float turn = f.bump(0.1f, 0.338f, 0.638f, 0.965f) - 0.107f * f.bump(0.0f, 0.104f, 0.104f, 0.212f) - 0.05f * f.bump(0.771f, 0.889f, 0.889f, 1.0f);
            float gz = f.bump(0.0f, 0.187f, 0.731f, 1.0f);
            f.aim(f.gaze.yaw - 3.0f * gz, f.gaze.pitch + (f.expr == E_CURIOUS ? 9.2f : 4.8f) * gz, 1.0f, f.gaze.roll - 3.2f * turn);
            m.x = 0.104f * turn, m.y = 0.018f * turn, m.turn = 13.0f * turn, m.squash = 0.021f * turn, m.ground = 0.28f;
            f.move(m);
            break;
        }
        case A_GLANCE: {
            float gz = f.bump(0.0f, 0.271f, 0.498f, 0.868f);
            float turn = f.bump(0.1f, 0.318f, 0.523f, 0.963f) - 0.073f * f.bump(0.75f, 0.889f, 0.889f, 1.0f);
            f.aim(29.0f * f.dir, f.gaze.pitch * 0.53f + 6.0f, gz, 2.0f * f.dir);
            m.x = 0.069f * turn * f.dir, m.y = -0.017f * turn, m.turn = 3.5f * turn * f.dir, m.squash = -0.015f * turn, m.ground = 0;
            f.move(m);
            if (f.expr == E_CURIOUS) f.liftEyes(0.66f * f.bump(0.03f, 0.16f, 0.26f, 0.49f));
            break;
        }
        case A_STARTLE: {
            float charge = f.bump(0.0f, 0.077f, 0.077f, 0.163f), recoil = f.bump(0.048f, 0.232f, 0.406f, 0.877f);
            float alert = f.bump(0.012f, 0.158f, 0.507f, 0.961f), settle = f.bump(0.64f, 0.81f, 0.81f, 1.0f);
            f.aim(8.0f, 6.0f, 0.63f * alert, 1.0f);
            f.liftEyes(0.99f * alert, 0.28f);
            m.x = -0.148f * recoil + 0.015f * settle, m.y = -0.153f * recoil + 0.014f * charge + 0.027f * settle;
            m.turn = -7.8f * recoil + 1.1f * settle, m.squash = 0.02f * charge - 0.049f * recoil + 0.024f * settle;
            m.scale = 1.0f - 0.077f * recoil, m.ground = 0;
            f.move(m);
            break;
        }
        case A_HOP: {
            float coil = f.bump(0.0f, 0.141f, 0.146f, 0.305f), push = f.bump(0.158f, 0.322f, 0.322f, 0.452f);
            float land = f.bump(0.626f, 0.769f, 0.769f, 0.903f), rebound = f.bump(0.811f, 0.909f, 0.909f, 1.0f);
            float flight = clamp01((p - 0.232f) / 0.468f), edge = flight < 1 - flight ? flight : 1 - flight;
            float phase = edge < 0.08f ? (edge * edge * (2.0f - edge / 0.08f)) / 0.08f : edge;
            float height = 4.0f * phase * (1.0f - phase);
            float rise = f.bump(0.05f, 0.25f, 0.355f, 0.716f), stretch = f.bump(0.514f, 0.621f, 0.63f, 0.767f);
            f.aim(f.gaze.yaw, f.gaze.pitch + 9.0f * rise - 3.5f * land);
            m.x = 0.041f * height, m.y = -0.218f * height, m.turn = -1.6f * coil + 4.8f * height - 1.9f * land;
            m.squash = 0.119f * coil - 0.039f * push - 0.034f * stretch + 0.101f * land - 0.019f * rebound, m.ground = 1.0f - height;
            f.move(m);
            if (f.expr == E_SMILE) {
                float bend = 0.015f * f.bump(0.161f, 0.355f, 0.55f, 0.715f);
                f.l.bend += bend, f.r.bend += bend;
            }
            break;
        }
        case A_LAUGH: {
            float grin = f.bump(0.0f, 0.169f, 0.636f, 0.991f), first = f.bump(0.054f, 0.222f, 0.236f, 0.379f);
            float second = 0.67f * f.bump(0.339f, 0.501f, 0.523f, 0.713f), beat = first + second;
            float smile = (f.expr == E_CONCERN ? 0.36f : f.expr == E_FIRM ? 0.67f : 0.92f) * grin;
            f.shut(smile, -1, C_GRIN);
            for (Eye* e : {&f.l, &f.r}) e->w += 0.092f * smile, e->h += 0.017f * smile, e->bend += 0.048f * smile + 0.018f * beat;
            f.gap = lerp(f.gap, 0.702f, smile);
            f.aim(0.0f, 9.0f + 5.0f * beat, smile, 0.0f);
            m.turn = -3.8f * first + 3.0f * second, m.squash = 0.075f * beat - 0.032f * grin, m.plant = true;
            f.move(m);
            break;
        }
        case A_WINK: {
            float closure = f.bump(0.063f, 0.263f, 0.45f, 0.76f), tip = f.bump(0.008f, 0.339f, 0.466f, 0.973f), rebound = f.bump(0.7f, 0.837f, 0.837f, 1.0f);
            int side = f.expr == E_UNSURE ? -1 : 1;
            f.shut(closure, side > 0 ? 1 : 0, C_WINK);
            m.x = side * 0.018f * tip, m.y = -0.017f * tip, m.turn = side * (3.6f * tip - 0.52f * rebound), m.squash = 0.012f * closure;
            f.move(m);
            break;
        }
        case A_PEEK: {
            float hide = f.bump(0.0f, 0.19f, 0.25f, 0.6f), emerge = f.bump(0.235f, 0.501f, 0.659f, 0.98f), spin = f.bump(0.303f, 0.551f, 0.697f, 1.0f);
            float lid1 = f.bump(0.044f, 0.154f, 0.2f, 0.297f), lid2 = f.bump(0.061f, 0.171f, 0.34f, 0.477f), gz = f.bump(0.169f, 0.335f, 0.692f, 0.916f);
            int side = f.dir, lead = f.expr == E_CURIOUS ? 0 : f.expr == E_UNSURE ? 1 : (side > 0 ? 1 : 0);
            f.shut(lid1, lead, C_PEEK);
            f.shut(lid2, 1 - lead, C_PEEK);
            f.aim((f.expr == E_CURIOUS ? 28.0f : 25.0f) * side, 16.0f, gz, -3.0f * side);
            m.x = (-0.065f * hide + 0.179f * emerge) * side, m.y = 0.112f * hide - 0.053f * emerge, m.turn = (-3.0f * hide + 9.4f * spin) * side;
            m.squash = 0.102f * hide - 0.019f * emerge, m.scale = 1.0f - 0.05f * hide, m.ground = 0.49f;
            f.move(m);
            break;
        }
        case A_STRETCH: {
            float coil = f.bump(0.0f, 0.135f, 0.135f, 0.311f), reach = f.bump(0.148f, 0.442f, 0.572f, 0.827f), bend = f.bump(0.307f, 0.583f, 0.616f, 0.88f);
            float sigh = f.bump(0.677f, 0.814f, 0.82f, 1.0f), closed = f.bump(0.037f, 0.213f, 0.627f, 0.825f);
            f.shut(closed, -1, C_REACH);
            f.aim(0.0f, 11.0f, closed, 0.0f);
            m.x = -0.084f * bend, m.turn = 2.3f * coil - 8.6f * bend + 1.8f * sigh, m.squash = 0.071f * coil - 0.124f * reach + 0.043f * sigh, m.plant = true;
            f.move(m);
            break;
        }
        default: break;
    }
}

// 播放器：循环的持续状态 + 叠加的一次性动作 + 状态 / 表情切换时的补间
struct Engine {
    State state = S_IDLE;
    Expr expr = E_NATURAL;
    Action act = A_NONE;
    int actDir = 1;
    double stateT0 = 0, actT0 = 0, morphT0 = -10;
    float morphDur = 0.3f;
    Pose from{}, last{};
    bool started = false;

    void set(State s, Expr e, double now)
    {
        if (started && s == state && e == expr) return;
        if (started) from = last, morphT0 = now, morphDur = stateInfo(s).morph;
        if (s != state || !started) stateT0 = now;
        state = s, expr = e, started = true;
    }
    void play(Action a, double now, int dir = 1) { act = a, actT0 = now, actDir = dir; }
    bool acting(double now) const { return act != A_NONE && now - actT0 < actionInfo(act).duration; }
    Pose sample(double now, float level)
    {
        const ExprDef& d = exprDef(expr);
        const ClipInfo& si = stateInfo(state);
        Frame f;
        f.expr = expr, f.level = level, f.gaze = d.gaze, f.gap = d.gap, f.l = d.l, f.r = d.r;
        f.duration = si.duration, f.elapsed = (float)(now - stateT0), f.progress = fmodf(f.elapsed, si.duration) / si.duration;
        runState(state, f);
        if (act != A_NONE && state != S_SLEEP) {
            const ClipInfo& ai = actionInfo(act);
            float e = (float)(now - actT0);
            if (e >= ai.duration)
                act = A_NONE;
            else {
                Frame a;
                a.expr = expr, a.level = level, a.gaze = f.gaze, a.gap = f.gap, a.l = f.l, a.r = f.r, a.dir = actDir;
                a.duration = ai.duration, a.elapsed = e, a.progress = e / ai.duration;
                a.beginAction(f.st, ai.takeover);
                runAction(act, a);
                f.gaze = a.gaze, f.gap = a.gap, f.l = a.l, f.r = a.r, f.st = a.st;
            }
        }
        Pose target{f.gaze, f.gap, f.l, f.r, f.st, state == S_SPEAK ? level : 0.0f};
        float t = ease((float)(now - morphT0), 0.0f, morphDur);
        last = t >= 1.0f ? target : blendPose(from, target, t);
        return last;
    }
};

}  // namespace bloub
