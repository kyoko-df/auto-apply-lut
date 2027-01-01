# LUTlab

[English](README.md) | 中文 | [日本語](README.ja.md)

用于批量视频与照片 LUT 调色的本地桌面工作台。React 19 + TypeScript 构建界面，Tauri 2 / Rust 管理文件、色彩与任务，FFmpeg 执行视频处理及共用 LUT 运算。

## 工作流

1. **导入素材**：多选视频、导入整个文件夹，或拖入视频、LUT 和文件夹。重复素材自动去重；元数据渐进读取，可停止继续添加。
2. **选择风格**：在右侧选择 LUT，调节 0–100% 强度。每个视频独立设置，可用 ⌘/Ctrl 点选、Shift 连选，将当前风格应用到所选或全部素材，并撤销修改。选择「原始色彩」可进行无 LUT 转码。
3. **对比预览**：拖动时间轴定位画面；在原片、分割对比、调色后之间切换。预览由 FFmpeg 生成，无需先导出视频，也不依赖 WebView 的视频解码能力。
4. **批量导出**：设置格式、编码、质量和输出目录。选择导出全部待处理素材或仅所选素材。队列显示实际编码器、平滑速度和预计剩余时间，支持取消、重试失败/取消项目、定位完成文件。更改风格或输出参数后，可重新导出。

界面提供支持中文、英文与日文的深色工作台，包含素材搜索、LUT 资料库、键盘快捷键与引擎诊断。`⌘/Ctrl + O` 导入视频，`⌘/Ctrl + Enter` 开始导出，`⌘/Ctrl + A` 全选，`⌘/Ctrl + Z` 撤销。素材与队列超过 80 项时按窗口渲染。

## 处理能力

| 功能     | 行为                                                                                                     |
| -------- | -------------------------------------------------------------------------------------------------------- |
| 导入视频 | MP4、MOV、MKV、AVI、WebM、M4V、WMV、FLV；实际解码能力取决于 FFmpeg                                       |
| LUT      | 3D CUBE、纯 1D CUBE、3DL、CSP，以及现有解析器支持的 M3D / LOOK / LUT 变体；混合 1D + 3D CUBE 会明确拒绝  |
| 导出     | MP4 / MOV / MKV，H.264 / H.265 / ProRes 422 HQ；ProRes 使用 MOV                                          |
| 音频     | 默认 AAC；可复制原始音轨，或在兼容封装下使用 PCM；映射所有输入音轨                                       |
| 尺寸     | 默认原始尺寸；可适配 720p / 1080p / 4K，保持比例并填充，不裁切；奇数尺寸补齐偶数                         |
| 并发     | 1–4 个视频，FFmpeg 线程预算随并发数分配                                                                  |
| 硬件编码 | macOS 尝试 VideoToolbox；其他平台尝试 NVENC / QSV；仅在硬件初始化/能力不支持时回退软件编码；同一引擎缓存确定不可用的编码器                                    |
| 输出安全 | 自动添加 `_lut_applied` 后缀，重名递增；先写同卷临时文件，成功后以不覆盖方式发布；失败和取消清理临时文件 |
| 帧预览   | 180 ms 防抖，1280 像素上限；同客户端新请求取消旧请求；32 MB / 32 项显示缓存 + 256 MiB / 8 项 16-bit 工作帧缓存 + 128 MiB / 8 项 LUT 缓存，最多 2 个预览渲染               |

预览和导出共享 LUT 准备及滤镜构造逻辑，在 16 位 RGB 中混合 LUT 强度。预览 JPEG 与有损导出在压缩精度和缩放上会有差别，不应把预览当作逐像素成片验证。

快速预览先缩小工作帧，准确预览先调色再缩放；调节强度可以复用解码帧与已解析 LUT。引擎发现会缓存成对可执行文件，并在路径、环境或文件版本变化时失效。

LUT 资料库使用当前视频首帧或当前照片生成真实缩略图，按 100% LUT 强度快速预览；仅渲染可见条目，后台最多串行处理一项。照片需先勾选按 sRGB 预览资料库 LUT；这不会替代导出前对当前 LUT 的确认。切换素材、输入解释、RAW 参数或引擎时会丢弃过期画面，浏览器模式不生成缩略图。

**色彩范围**：默认保持输入，不做隐式色域转换；界面展示色域、传递函数和位深。可明确选择 Rec.709 解读，或将 Rec.2020 PQ / HLG 转为 Rec.709 SDR，再应用风格 LUT。此选项作用于整个批次，不同输入空间请分批处理。HEVC 支持 8/10-bit 4:2:0，H.264 为 8-bit，ProRes HQ 为 10-bit 4:2:2。不会自动识别相机 Log，也不提供 HDR / Dolby Vision 母版工作流。

新增手动 Sony S-Log3 / S-Gamut3.Cine、S-Log3 / S-Gamut3 → Rec.709 SDR。选择后需确认整个批次均为对应的标准色域、全范围编码和 BT.709 YCbCr 矩阵；不适用于 limited 范围转码、VENICE 专用色域或其他 Log 曲线。转换按 [Sony 技术定义](https://www.sony.jp/ls-camera/knowledge/pdf/TechnicalSummary_for_S-Gamut3Cine_S-Gamut3_S-Log3_V1_00.pdf) 解码为浮点线性光、转换色域、固定 Mobius 高光压缩，再编码为 Rec.709 并应用创意 LUT；超出 Rec.709 色域的颜色会裁切。这是技术 SDR 渲染，不是 Sony s709/LC-709 创意外观。不要再叠加 Log 还原 LUT；自动模式仍不转换。

**恢复与边界**：工作区会原子保存素材、参数、选择、输出路径和最近批次。正常退出前等待保存，导出中退出需取消并等待进程结束；异常退出后的未完成任务恢复为待重试，从头重新导出，不做编码断点续传。损坏设置/资料库保留备份并提供恢复入口，保存失败有明确提示。实时回放模式通过 WebView 解码加 GPU 3D LUT（由与导出相同的 FFmpeg 滤镜链烘焙）渲染 MP4/MOV/M4V 片段——它是近似效果，仅支持自动/Rec.709 SDR 输入；暂停后的静态帧仍是精确参考。浏览器模式仅用于查看界面，实际文件处理需要桌面应用。

展开预览下方的 RGB 直方图，可查看各通道的 256 档分布和高光裁切数量。可选洋红色遮罩标记调色后任一 RGB16 通道达到 65535 的像素，统计发生在显示编码前，范围为缩放后的当前预览或照片局部，并排除全透明像素。统计随 LUT 强度和输入解释更新，不代表全分辨率导出检查或 RAW 传感器曝光测量；快速预览仍为近似效果。

## LUT 收藏与分类

在左侧 LUT 资料库中点击星标收藏，使用「仅看收藏」、自定义分类与名称搜索组合筛选。点击「新建分类」或「管理分类」创建、重命名和删除分类；每个 LUT 属于一个分类，收藏独立保存。进入「批量归类」后勾选 LUT，或「全选结果」选择包括窗口外条目在内的全部筛选结果，再应用目标分类。筛选条件改变会清空批量选择。

收藏和分类保存在现有 SQLite 资料库中，旧资料库自动迁移；重复导入、刷新信息和重启后保留。最多 100 个分类，名称为 1–80 个 Unicode 字符，同名不区分大小写；单次最多归类 10000 个 LUT。批量归类失败会整组回滚；读取或保存失败明确报错。删除分类将其中的 LUT 置为「未分类」并保留收藏，原 LUT 文件路径、素材调色和预设引用保持稳定。整理不会重置已完成导出、刷新引擎或改变缩略图内容缓存。

## 调色预设

在右侧「调色预设」中保存当前 LUT 和强度，命名后可跨批次、重启后复用；支持重命名、删除、应用到当前或选中素材，以及一次撤销整组应用。视频和照片预设分开管理，最多保存 100 项。ARW 可选择同时保存 RAW 曝光和白平衡，包含显影参数的预设仅适用于 ARW，混选 RGB 照片时整组拒绝应用。

保存和应用前会读取并验证 LUT，内容变化、丢失或失效时明确报错，应用失败不会修改任何目标。预设保留对原 LUT 文件的引用，不内嵌或复制 LUT。照片应用后仍需确认按 sRGB 使用 LUT；输入色彩转换、RGB 输入配置和导出设置保持独立。删除预设不改变已调色的素材，也不删除 LUT 文件。设置保存失败会回滚，损坏配置保留原字节备份。详见[预设说明与验收](docs/look-presets.md)。

## 照片模式

顶部切换为「照片」，导入 JPEG、PNG 或单页 TIFF；也支持 SDR Sony HIF/HEIF/HEIC 和 Sony ARW。选择 LUT 后确认按 sRGB 输入和输出使用，再调整强度；可同步到多选或全部照片。预览支持原图、调色后、分割对比、适应窗口和 100% 局部查看；快速模式是近似效果，100% 局部始终使用精确流程。

照片先按内嵌 ICC 或明确的 sRGB 声明转换到 16 位 sRGB，再应用与视频共用的 LUT 强度算法。未标记或无效配置需要手动指定 sRGB、Adobe RGB 或 Display P3。导出保持方向校正后的原尺寸，支持 JPEG 8 位、PNG/TIFF 8 或 16 位，默认 PNG 16 位，嵌入 sRGB ICC。PNG 可以保留透明通道；透明照片导出 JPEG/TIFF 前必须选择合成背景。

照片批次最多并行 2 项，同时受内存预算约束。主要拍摄信息按允许列表保留，定位信息默认不保留；不复制原缩略图、MakerNote 和完整 XMP。同步库的解码与编码采用合作取消，取消中会等待当前不可中断阶段返回并清理后再结束。照片与视频的队列、选择和编辑参数随工作区恢复。

macOS、Windows、Linux 共用照片解码与色彩处理：HIF/HEIF/HEIC 由支持完整主图像及 grid 的 FFmpeg/ffprobe 9+ 解码；外部预编译并静态链接的 LibRaw 0.21.4 完整显影 Sony ARW，默认使用拍摄白平衡和固定参数，不提取内嵌 JPEG 作为成片。LittleCMS 将 RGB16 正确规范到 SDR sRGB；已是 sRGB 的图像跳过恒等转换，再套照片 LUT。ARW 支持显影前 −2 至 +3 EV 曝光，以及拍摄时/日光/自动白平衡；可重置、撤销并同步至已选 ARW，参数随工作区保存并用于预览和导出。增加曝光可能裁切高光，效果不保证与相机 JPEG 或其他 RAW 软件相同。不支持的引擎或相机压缩格式会明确报错。HLG/PQ 即使手动指定 sRGB 也会拒绝，需先明确转换为 SDR。照片 sRGB LUT 与 S-Log3 视频流程独立。目前仅在 Apple Silicon Mac 完成运行验证；Windows/Linux 仍需各自完成原生构建和运行验收。详见 [输入说明与测试](docs/photo-native-inputs.md)。

首版不包含 AVIF、CMYK、HDR 照片、透明/浮点/多页 TIFF、APNG、BigTIFF、色调曲线或局部蒙版，也不能导入 Lightroom/Capture One 预设。文件限额为 512 MiB、6400 万像素、单边 32768，同时必须满足内存预算；超限会明确拒绝，导出不会悄悄缩小。

## 本地开发

需要 Node.js、pnpm、Rust 及平台对应的 Tauri 构建工具。安装 FFmpeg 与 ffprobe，并加入 PATH；也可在应用设置中选择 FFmpeg，同目录下应包含 ffprobe。

```bash
pnpm install
pnpm prepare:libraw  # macOS / Windows: pinned official static library
pnpm tauri dev
```

仅查看前端：

```bash
pnpm dev
```

构建：

```bash
pnpm build
pnpm tauri build
# macOS 本地调试应用包
pnpm tauri build --debug --bundles app
```

## 独立 release 应用

**Full 版本内置 FFmpeg 和 ffprobe，使用者不需要安装 Node.js、Rust、Homebrew 或 FFmpeg。** 当前已配置可复现下载的目标为 **Apple Silicon / macOS 15+**，固定使用 FFmpeg 9.0.2 静态构建。系统自带的 WebKit 和系统库仍是平台运行环境。

```bash
# 开发机首次构建：下载固定引擎、验证 SHA256、编译 release 并打包
pnpm release:mac:arm64

# 已准备引擎后的构建
pnpm tauri:build:full:mac:arm64

# 对实际 .app 做独立验收（仅系统 PATH、真实编码/预览、代码签名）
node scripts/verify-macos-release.mjs \
  src-tauri/target/aarch64-apple-darwin/release/bundle/macos/LUTlab.app
```

生成位置：

- 应用：`src-tauri/target/aarch64-apple-darwin/release/bundle/macos/LUTlab.app`
- 安装镜像：`src-tauri/target/aarch64-apple-darwin/release/bundle/dmg/LUTlab_0.2.0_aarch64.dmg`

下载 URL 和 SHA256 固定在 `src-tauri/resources/ffmpeg-manifest.json`，二进制不提交 Git。打包前会检查架构、动态依赖、必要编码器/滤镜，并真实执行 H.264 / HEVC / ProRes + 音频和 JPEG 预览以及 RGB16 FFV1/NUT 工作帧缓存。依赖 Homebrew 动态库的二进制会被拒绝，Full 检查不允许跳过。运行时优先使用应用内成对的 FFmpeg / ffprobe；应用设置中的显式路径覆盖仍有效。

`tauri:build:full:mac` 构建当前 Mac 架构；`tauri:build:full:mac:universal` 需要额外提供 Intel 和 ARM 两套静态引擎及 Rust target。`tauri:build:full:win` 需要在 Windows 构建机提供经验证的 x64 静态引擎，配置已包含离线 WebView2 安装器；本次没有完成 Intel、Windows 或 Linux 实机验收。Lite 版本仍依赖外部 FFmpeg，不属于免依赖发行包。

标签 CI 默认构建 macOS ARM Full **草稿发布**；Windows 是手动任务，需配置已审计的 `FFMPEG_WINDOWS_VENDOR_URL` 和 `FFMPEG_WINDOWS_VENDOR_SHA256` 仓库变量。vendor 压缩包必须是包含 `windows/x86_64/ffmpeg.exe` 和 `windows/x86_64/ffprobe.exe` 的 ZIP。上游构建（gyan.dev、martin-riedl.de 等）不提供这种目录结构，需用 `scripts/package-windows-vendor.mjs` 对已审计的压缩包重新打包：

```bash
node scripts/package-windows-vendor.mjs --archive ffmpeg-9.0.2-essentials_build.zip --output lutlab-ffmpeg-vendor.zip
```

每个二进制都会按发布构建相同的架构与系统 DLL 规则重新检查；ZIP 是确定性的（固定时间戳和条目顺序），同一输入重复执行会得到相同的 SHA256。将产物上传到稳定的 HTTPS 地址，并把脚本输出的值设为 `FFMPEG_WINDOWS_VENDOR_SHA256`。CI 打包出 NSIS 安装器后，会静默安装并通过 `scripts/verify-windows-release.mjs` 对原始与重定位目录执行独立验收，通过后才上传草稿发布。

本地 macOS 包使用 ad-hoc 签名，尚无 Apple Developer ID 签名与公证。对外公开分发前还需补齐对应源码交付材料，详见 [第三方许可与来源记录](THIRD_PARTY_NOTICES.md)。

## 验证

```bash
pnpm test
pnpm test:release
pnpm build
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo check --manifest-path src-tauri/Cargo.toml
```

Rust 中的真实视频测试使用可发现的 FFmpeg 生成小型测试素材，覆盖强度像素、1D CUBE、特殊字符路径、多音轨、并行处理、输出不覆盖、硬件编码回退、预览缓存与子进程取消。本地没有可发现的 FFmpeg 时，相关测试会提前返回；发行 CI 通过 `LUTLAB_REQUIRE_MEDIA_TESTS=1` 将缺少引擎变为失败；完整验收应使用系统引擎或设置 `FFMPEG_PATH` / `FFPROBE_PATH` 指向已下载的内置引擎，不能把提前返回算作媒体验收。

手动验收应包含：导入不同分辨率的两个视频与一个 CUBE → 调节强度并对比任意帧 → 应用全部 → 并行导出 → 使用 ffprobe 检查成片时长、尺寸和音轨 → 再次导出确认重名安全 → 取消长任务 → 重试 → 切换 FFmpeg 路径并重新预览。

## 代码结构

- `src/App.tsx`：工作台布局、导航、原生拖入与快捷键。
- `src/components/ExportInspector.tsx`：LUT 强度、编码组合、导出参数与输出操作。
- `src/components/FramePreview.tsx`：时间轴、分割预览、防抖与过期结果处理。
- `src/workspace/useWorkspace.ts`：导入、设置持久化、任务快照、轮询、取消与重试。
- `src/workspace/model.ts` / `types.ts`：纯状态转换、设置迁移、前后端数据契约。
- `src-tauri/src/commands/preview.rs`：分层缓存、可取消的帧预览服务。
- `src-tauri/src/commands/workspace.rs` / `startup.rs`：工作区原子保存、安全退出、启动存储恢复。
- `src/components/WorkspaceStatus.tsx` / `WindowedList.tsx`：恢复与退出交互、大列表窗口渲染。
- `src-tauri/src/commands/batch_manager.rs`：批量验证、输出命名、并发调度、逐项状态。
- `src-tauri/src/core/ffmpeg/lut.rs`：预览/导出共享的 LUT 准备与强度滤镜。
- `src-tauri/src/core/ffmpeg/processor.rs`：FFmpeg 子进程、进度、取消、编码回退、安全发布。
- `src-tauri/src/database/`：LUT 资料库与历史任务快照。
