# Android 文件访问、调试与虚拟屏幕设计

## 请求与交付

在现有 Bambao Android 应用中完成沉浸式状态栏适配，修复系统文件夹选择，加入手机应用浏览、Root 和 ADB Shell 调试、独立虚拟屏幕，以及对话内构建与导出 APK。最终交付包含本机 Node 服务的已签名 arm64 APK。

用户已说明手机具备 Root，并提供 dsh-Go、其 Root fork 与 agent-vscreen 作为参考。用户进一步明确，对话中必须能从项目源码构建新的 App，缺少环境时自行寻找并下载匹配环境，最后将 APK 保存到系统文件夹。

## 已确认的工程事实

- 桌面和 Android 使用 Tauri，网页界面使用 React，手机本机服务使用随 APK 打包的 Node。
- `apps/desktop/scripts/android-runtime.ts` 生成 Android 权限、MainActivity 桥接与保活服务。Android 生成目录被 Git 忽略，持久修改必须进入生成脚本或受版本管理的原生模板。
- FolderPicker 的系统选择按钮调用 `fs.pick`，服务端 `native-dialog.ts` 对 Android 进入 Linux 的 zenity／kdialog 分支。当前桥接只支持打开已有文件夹，缺少系统目录选择及结果回传。
- 已有 status bar 高度桥接和 CSS 安全区处理，需要结合实际窗口布局核对重复留白、横屏挖孔和底部导航区。
- computer-use 插件已有外部 ADB 驱动，可以复用应用操作协议及设置入口。
- 本机可访问 Android SDK、JDK、ADB 与 WSL Ubuntu。目前 ADB 设备列表为空，Rust、Node、NDK 版本及 Linux 构建依赖仍需完整核对。

## 接入方案比较

1. 在 Bambao 内集成 Android 目录选择、受控原生桥接、Root 进程和虚拟显示。能够交付单个 APK，复用本机引擎和现有 computer-use。需要维护 Android 显示服务及系统版本适配。
2. 通过 agent-vscreen 的 HTTP／MCP 接口连接独立安装的服务应用。能够复用其完整运行能力，需要额外安装和配置该应用。
3. 使用外部电脑 ADB 控制手机。能复用现有 ADB 驱动，手机单独使用时还需要另一台主机。

建议采用方案 1。Root 手机使用本机特权进程，ADB 作为可选连接方式。agent-vscreen 的 MIT 代码可按需要复用并保留许可证和署名。dsh-Go 的 AGPL 实现用于参考命令执行、超时回收和权限状态处理，复用代码时保留其版权信息。

## 功能和操作路径

### 沉浸式系统栏

窗口使用 edge-to-edge。状态栏和导航栏透明，图标明暗跟随应用主题。由 WindowInsets 将上下左右的系统栏和挖孔安全距离通知页面，页面在顶栏、全屏弹窗、目录选择和底部输入区域应用一次安全区。

键盘高度与系统导航区域共同计算，避免输入框遮挡和重复底部空白。覆盖 Android 11 及以上，按现有工程的最低版本保留基本功能兼容。

### 手机文件夹与文件访问

FolderPicker 在本机 Android 模式调用 `ACTION_OPEN_DOCUMENT_TREE`，通过异步结果回传选择或取消状态。后台权限不足时提供进入“所有文件访问”设置的入口，返回应用后刷新权限状态。

对于主存储、可移动存储和应用自有 DocumentsProvider，解析并验证本机服务可使用的路径，确认目录存在并可读取后才创建工作区。保留可持久化的 URI 授权，重启后重新核验。

SAF 提供的云盘或虚拟目录可能没有 POSIX 路径。本机工作区依赖真实路径，此时显示原因并允许重选本地目录。文件附件继续通过原有上传入口处理其内容 URI。

### 手机调试入口

在现有设置中加入“手机调试”，提供以下布局。

```text
手机调试
  连接方式    Root / ADB
  状态        未连接 / 已授权 / 已连接 / 失败原因
  连接或检查  ADB 配对、连接、断开

  对话工具    工具开关、Shell 后端、对话构建的 APK 导出目录
  应用        搜索、系统应用筛选、包名和版本、在虚拟屏幕中启动
  Shell       命令输入、执行、停止、退出码、标准输出、错误输出
  虚拟屏幕    创建、应用选择、启动、画面预览、返回、主页、停止
```

首次 Root 检查通过 `su -c id` 获取实际 UID，授权由手机已有 Root 管理器处理。执行显式选择的 Root 命令，显示身份、退出码和错误，提供停止和超时处理。大输出采用有界读取或临时文件，及时回收子进程，避免管道阻塞。

本机对话默认提供手机 Shell 工具，用户可以从手机调试设置关闭。Shell 自动选择已授权的 Root 或已连接的 ADB，用户也可以设定首选后端。工具沿用设备授权及对话权限模式，支持超时、取消，返回后端、退出码和输出。

ADB 路径复用现有 computer-use 驱动，支持地址、端口、配对码和设备状态。手机 APK 打包 Android 可执行的 ADB 工具及必要库，支持本机无线调试配对与连接。配对码只用于当前请求。连接失败保留诊断信息。ADB 构建依赖在编码前通过下载和运行入口核验。

应用列表显示包名、名称、版本及系统应用标志，可供模型查询和启动。Android 包可见性声明覆盖设备管理功能。APK 导出来自对话中完成的 Gradle 构建，目标目录可在手机调试中保存。

原生桥接只向应用信任的本地页面开放，特权操作经本机服务鉴权入口执行。远程网页不能直接取得手机 Root 操作权限。

### 独立虚拟屏幕

参考 agent-vscreen 的 DisplayManager 与 ImageReader 实现，通过 Root 启动 app_process 显示服务。优先采用 shell UID 2000，处理不支持切换 UID 的 Root 管理器。App 与服务之间使用 Binder 或带随机凭据的本机 IPC，验证调用者及协议版本。

显示使用独立内容标志，创建时即绑定持续有效的 Surface，维护真实 Display ID、尺寸、密度和方向。先提供 720×1280 的可调整竖屏默认配置，旋转后返回与输入坐标一致的画面。启动目标应用时显式传入虚拟 Display ID。设备或应用拒绝副屏启动时返回具体失败，用户可以继续选择其他应用。

`android-phone` 内置技能在本机 Android 对话中引导模型使用应用、画面、Shell 和构建工具。模型打开应用时按需创建或复用独立虚拟屏幕，并收到画面。点击、滑动、文字输入和按键均绑定该 Display ID。沿用现有操作记录与控制开关。

停止时终止刷新并释放 Display、ImageReader、Surface 和进程资源。进程死亡后显示断开，重连时核对服务实例，避免复用旧 Display ID。兼容目标为 Android 11 及以上，具体 ROM 的副屏限制需要设备验证。

### 对话中构建新的 Android App

向本机智能体提供环境检查、环境准备与 APK 构建工具。检查当前项目的 Gradle wrapper、Android Gradle Plugin、compileSdk、Java 要求及设备 CPU 架构，优先复用已存在且可运行的工具。

缺失时在应用私有目录准备 ARM64 Ubuntu／PRoot、匹配的 JDK、Android SDK 命令行工具、平台包和可在 ARM64 上运行的资源编译器。需要区分宿主 Android 可执行文件与 Ubuntu ELF，不能将 Google 默认 Linux x86_64 aapt2 当作 ARM64 工具执行。使用构建工具覆写将项目资源编译绑定到可运行的 aapt2。SDK 下载和许可证要求通过日志向用户呈现。

构建遵循项目已有 wrapper 和任务配置，默认使用当前工作区和 assembleDebug，支持显式 release 任务及项目签名。工具展示下载、安装、编译、签名和产物导出的阶段，支持取消、重试及读取错误。成功时把本次生成的 APK 复制到用户本次指定的目录或设置里保存的目录，初始值为 `/storage/emulated/0/Download/Bambao`。复制失败时保留原产物并返回原始位置与具体权限问题。

智能体可据错误继续修复项目并重试。Android SDK 不支持的原生交叉编译工具链须明确返回诊断，再寻找匹配的 ARM64 构建工具，不将任务标记为成功。先验收普通 Java／Kotlin Android Gradle 项目的完整构建与输出路径。

## 实施边界与待实现者决定项

保留现有桌面、远程服务器和外部 ADB 使用路径。新增入口沿用现有组件与主题。是否把 Kotlin 源码从字符串模板拆出，由实现者依改动规模决定。

不复制 dsh-Go 的完整 Flutter 客户端。APK 自身继续使用现有 Tauri 构建链。agent-vscreen 仅复用此次功能需要的显示、Root 启动和输入逻辑，保留所采用文件的授权信息。

最终交付同时覆盖修改后的 Bambao APK，以及 Bambao 对话内从源码生成新 APK、自动补齐环境并导出到系统文件夹的能力。

## 验收与交付

1. 运行受影响模块的类型检查、已有相关测试和前端生产构建。为系统选择结果、Root 命令取消、输出限制和 Display ID 隔离增加能捕获具体回归的测试。
2. 检查生成的 Manifest、Kotlin、权限声明与 native library 打包内容。完成 Android Rust、Gradle 和 APK 构建。
3. 使用模拟器验证启动、界面、系统文件选择和安全区，并检查日志。模拟器具备可用 Root 时运行 Root Shell 和副屏流程。
4. 核验 APK 签名、包名、架构和内置本机服务，输出文件位置、大小、SHA-256 与安装说明。优先复用本机已有匹配签名；若缺失则使用持久保存的本地签名，并明确无法确认与旧版签名一致。
5. 真实手机未连接时，交付中明确 Root 管理器授权、厂商 ROM 副屏行为及实机沉浸式布局仍待设备验证，列出已完成的模拟器检查。

## 参考

- https://github.com/ccch1mneyyy/dsh-Go
- https://github.com/ghjicb/dsh-Go
- https://github.com/kilolonion/agent-vscreen
