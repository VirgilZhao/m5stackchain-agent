# 第三方声明

## AwA.Bloub / Bloub

机器人"脸"的动画移植自 AwA.Bloub（https://github.com/AwAUI/AwA.Bloub），它的造型、轮廓和动画编排来自上游 Bloub（https://github.com/meowsora/bloub）。两者都以 MIT 许可发布。

用到的部分：

- `src/blob_shapes.h`：身体轮廓（Octopus、Cloud），由 `tools/gen_blob.py` 从 `BloubContours.cs` 里的路径采样成极坐标半径表。
- `src/bloub_anim.h`：缓动曲线、姿态结构、九种表情的眼形参数、六个持续状态和十个一次性动作的关键帧数值，移植自 `PoseFrame.cs`、`BloubExpressions.cs`、`BuiltInStates.cs`、`BuiltInActions.cs`，用 C++ 重写并做了精简（没有球面透视、没有点阵风格；另加了原版没有的"头晕"状态和说话时的嘴）。
- `src/main.cpp` 里"脸"一节的身体变换与绘制按它的做法实现。

许可全文：

```
MIT License

Copyright (c) 2026 AwA.Bloub Contributors
Original Bloub design, shapes, animation choreography, and shader models:
Copyright (c) MeowSora (https://github.com/meowsora/bloub)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Claude 与 Codex 图标

`src/icons.h` 里的 Claude 图标和 Codex 图标由 `tools/gen_icons.py` 从本机已安装的官方应用（Claude.app、ChatGPT.app）自带的图标资源缩放生成。它们是各自所有者（Anthropic、OpenAI）的商标和受版权保护的作品，版权归各自所有者；这里仅用于在屏幕上标识对应的产品，没有修改形状或拼接成新图案，不表示与这两家公司有任何关联或得到其认可。

## ESP-SR（唤醒词）

唤醒词检测用的是乐鑫（Espressif）的 ESP-SR 2.6.2：

- 检测库（WakeNet）已经编译在 Arduino 核心自带的 ESP-IDF 库里，固件直接链接。
- `models/` 下的三个模型目录（`wn9_nihaoxiaozhi_tts` 和 `wn9_nihaoxiaozhi`「你好小智」、`wn9_histackchan_tts3`「Hi Stack Chan」）原样取自乐鑫组件仓库的 `espressif/esp-sr` 2.6.2（<https://components.espressif.com/components/espressif/esp-sr>）里的 `model/wakenet_model/`，没有改动。`models/srmodels.bin` 是 `tools/pack_models.py` 把它们打成的镜像，格式与 esp-sr 的 `model/pack_model.py` 相同。

ESP-SR 的许可证是 ESPRESSIF MIT License，只许可用在乐鑫的芯片产品上（本项目的 CoreS3 是 ESP32-S3），全文见 `models/LICENSE.esp-sr`。
