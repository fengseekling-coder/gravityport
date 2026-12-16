# GravityPort 中文使用指南

GravityPort 是一个 AI 素材管理工具：把 ChatGPT、Gemini、Flow、Google AI Studio、Codex、Grok、即梦、Lovart 生成的图片和视频，连同 Prompt、参考图和来源，自动收进本地素材库。它不负责生图，而是在生成完成后把图片/视频、Prompt、来源、参数和版本归档为可检索、可复用的本地素材。

## 许可与商用

GravityPort 采用 [PolyForm Shield License 1.0.0](../LICENSE)，源码公开，但不是 OSI 认可的开源软件。

- 任何人都可以免费使用，包括工作中使用和接单使用。
- 可以修改和转发；转发原版或修改版时，必须保留许可证条款和 Required Notice。
- 不允许用 GravityPort 的代码做和它竞争的产品，包括改名或稍作修改后发布，免费提供也不行。拿不准时见 [商用说明](../COMMERCIAL-LICENSE.md)。

## 产品边界

- **Codex** 负责 AI 生成、理解和任务执行。
- **Grok Build CLI** 可在本地生成图片与视频。
- **网页生图扩展**可选，用于把 ChatGPT、Gemini、Flow、Google AI Studio、即梦（Jimeng）、Midjourney 和 Lovart 的网页成图/成片及其可用上下文发送到本机 GravityPort，也可以在 Pinterest 网页上右键手动保存图片；开启自动入库后，也会代为收录 ChatGPT 桌面应用里生成的图片。
- **GravityPort** 负责自动收集、归档、检索和版本管理。
- 另外还支持 **Cowart 画布归档**等集成：从 Cowart 画布自动归档快照，配置见下文「自动归档 → Cowart 画布」。

GravityPort 当前是绑定 `127.0.0.1` 的本地 Web 应用，也提供共享同一套 UI/Runtime 的 Electron 桌面壳。macOS arm64 是现有桌面开发目标，Windows 10/11 x64 提供安装程序，但还没有代码签名。它不是云服务，也不调用 Grok API，不应通过公网或反向代理暴露。

## 环境要求

- 源码模式需要 Node.js 22 或更高版本、npm；桌面开发目前覆盖 macOS arm64 与 Windows 10/11 x64。Windows 首次执行 `npm ci` 时请优先使用仓库 `.nvmrc` / `.node-version` 固定的 Node 22.x，与 Windows CI 保持一致，避免 Node 24 下 Electron node-gyp 工具链解析差异触发不必要的 ClangCL 编译要求。
- 要自动归档 Codex 生图，需要安装 Codex Desktop。
- 要自动归档 Grok 媒体，需要本机已登录并可写入 `~/.grok/sessions` 的 Grok Build CLI。
- Cowart 自动归档需要安装 Cowart 插件；不使用 Cowart 时不影响 GravityPort 的其他功能。
- 网页生图归档需要 Chrome。使用 GravityPort Desktop App 时会自动生成本机 Token，并只授权 GravityPort 开发版与 Chrome Web Store 正式版这两个固定扩展来源完成本地配对；仅源码 `npm start` 模式需要手工配置 `GRAVITYPORT_WEB_CAPTURE_TOKEN` 与 `GRAVITYPORT_WEB_CAPTURE_ORIGINS`。要收录 ChatGPT 桌面应用里生成的图片，还需要扩展已配对、Chrome 已登录 chatgpt.com，并开启「发现新图时自动入库」。

### Windows 10/11 x64 Preview 状态

之前的版本在 Windows 真机上验证过：应用启动、本地 SQLite、Sharp 原生图像处理、素材库/资产检视器，以及 Codex 素材自动收录；换成新界面之后还没有在 Windows 真机上重新验证。Windows 使用原生标题栏，但隐藏 Electron 默认菜单栏；菜单 accelerator 仍保留。

Windows 上的 Grok/Cowart 来源目录尚未完成真机验证，暂不把推测路径写成正式默认值。当前打包版已经支持在应用内读取官方 release manifest、下载对应版本的更新 ZIP、校验文件大小与 SHA-256，并在退出本地 Runtime、释放文件锁后通过独立更新辅助进程原位替换应用目录；替换失败时会回滚旧目录。首次安装用安装程序，它把应用装在 `%LOCALAPPDATA%\Programs\GravityPort\app`，应用内更新替换的正是这个文件夹。Windows 代码签名仍属于发布阶段工作，因此当前 Windows 构建仍应视为测试版，而不是正式签名发行版。

macOS Desktop 与 Web Capture 的后台监督服务共用同一资料库和本地端口。新版 Desktop 启动时会先发布一个最多 90 秒有效（覆盖 Desktop 最长 30 秒的旧 Runtime 退出等待和自身启动）、绑定当前 PID 与进程启动身份的接管标记；监督服务看到后会停止自己拉起的后台 Runtime 并让 Desktop 接管。若 Desktop 启动失败，标记会自动过期，后台服务恢复。这样覆盖安装/重启 GravityPort 时不应再需要手动结束仓库里的 `server.mjs`。外部非 GravityPort 服务、不同资料库的 GravityPort Runtime 仍不会被自动终止。

Windows 上没有 Mac 那样的常驻后台收图；App 关着时，浏览器扩展收到的图会先存在扩展的离线队列里，下次打开 App 再入库。

### 本地视觉搜索（已移除）

本地视觉搜索（按画面找相似图、文字搜图）已整块移除：设置里没有「模型」页，检视器不显示相关推荐，GravityPort 不会下载任何模型，启动时还会清掉旧版本留在本机的视觉模型与索引数据。找图请用分组、自动堆叠、搜索框，或通过 MCP 让 AI 代理检索。

## 安装桌面版

普通使用直接从[官网下载页](https://gravityport.azhuilab.com/#download)下载桌面版即可，不需要源码：

- **macOS（Apple 芯片）**：DMG，把 `GravityPort.app` 拖进「应用程序」。
- **Windows 10/11 x64**：安装程序，双击就装好，开始菜单和桌面会出现 GravityPort（目前是 Preview 测试版）。不需要管理员权限；卸载在「设置 → 应用」里，素材库和设置会保留。以前用解压版的话，装好后可以删掉原来解压出来的文件夹，素材库不受影响。
- **网页生图扩展（可选）**：开发者模式加载的 ZIP，安装步骤见[官网安装指南](https://gravityport.azhuilab.com/guide/)。

装好后，应用会在「设置 → 关于」里自己检查更新。

### 第一次打开

Mac 版已通过 Apple 公证；Windows 版还没有代码签名，第一次运行安装程序时系统可能会提示风险。

- **macOS**：第一次打开 GravityPort 时，系统会询问是否打开从互联网下载的 App，点「打开」即可。之后不会再问。
- **Windows**：如果 SmartScreen 提示「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」。只在运行安装程序时出现一次。

要用网页生图扩展的话，先打开桌面版再加载扩展。加载后会打开扩展设置页，点「连接 GravityPort」，再在 GravityPort 弹出的窗口里点「允许连接」。

## 本地启动（源码）

以下命令从源码启动开发/本地服务，默认地址为 `http://127.0.0.1:43517`：

```bash
git clone https://github.com/fengseekling-coder/gravityport.git
cd gravityport
npm ci
npm test
npm start
```

仓库不包含真实或演示媒体素材。开发和测试请使用临时夹具或你自己准备的测试文件；真实个人素材库应使用独立目录，不要把仓库工作目录当作生产素材库。

## SQLite 素材库与迁移

默认素材库是 `~/GravityPort Library`；从旧版本升级的用户沿用原来的位置——旧位置通常是 `~/MOSA Library`：电脑上已有它就继续用它，两处都没有才新建 `~/GravityPort Library`（规则在 `lib/library-location.mjs`）。迁移完成后，里面包含数据库文件、原图、预览图、缩略图和 JSON/Prompt 备份：

```text
~/GravityPort Library/
├── mosa.db
├── assets/<project>/original/
├── assets/<project>/mediums/
├── assets/<project>/previews/
├── assets/<project>/thumbnails/
└── legacy-json-backup/
```

迁移前先做只读检查：

```bash
npm exec gravityport -- migrate --dry-run --library /absolute/path/to/library
```

示例使用 `gravityport` 命令名；旧命令名 `mosa` 仍可用，指向同一个 `bin/mosa.mjs`。

确认无问题后再迁移、校验和补全派生图：

```bash
npm exec gravityport -- migrate --library /absolute/path/to/library
npm exec gravityport -- verify --library /absolute/path/to/library
npm exec gravityport -- thumbnails rebuild --library /absolute/path/to/library
```

迁移会校验 JSON、原图、哈希和空分组。未完成或失败时不会激活 SQLite；完成后 SQLite 是唯一运行期权威，JSON 只保留为备份和兼容回退，不做双写。

### 素材库备份与恢复

SQLite 迁移完成后，可以把整个 GravityPort 素材库备份到另一个空目录：

```bash
npm exec gravityport -- backup --library /absolute/path/to/library --to /absolute/path/to/backup
npm exec gravityport -- backup-verify --from /absolute/path/to/backup
```

备份包含 SQLite 快照、受 GravityPort 管理的原图/派生文件、参考图附件和迁移完成标记。只有在库校验通过并写出带文件大小与 SHA-256 的 `backup-manifest.json` 后，这个目录才被视为完整备份。

恢复必须显式指定一个空目录，不会覆盖现有素材库：

```bash
npm exec gravityport -- restore --from /absolute/path/to/backup --to /absolute/path/to/restored-library
```

恢复前会先校验备份清单和文件哈希，恢复后会把受管理的绝对路径重定位到新目录并再次执行素材库完整性校验。建议备份时尽量暂停大批量导入/网页捕获；若备份过程中素材文件被并发永久删除，GravityPort 会让本次备份失败，而不是发布一个数据库仍引用缺失文件的快照。

## 自动归档

### Codex 生图

服务运行时，GravityPort 跟随 Codex 自己的本地数据根。若设置了 `CODEX_HOME`，就以该目录为准；未设置时 macOS/Linux 使用 `$HOME/.codex`，Windows 使用 `%USERPROFILE%\.codex`。

默认自动收录使用两条互补通道：`<CODEX_HOME>/generated_images/` 是标准图片来源，`<CODEX_HOME>/sessions/` 是生成事件与元数据来源。正常情况下 GravityPort 优先收标准落盘图片，再按同一 Codex session 补齐 Prompt、模型、call ID 和生成时间。Prompt 优先使用 Codex 实际交给生图工具的提示词；拿不到时才回退到这次任务的用户消息，并且只保留「## My request:」之后的内容，不会把 Codex 粘贴文件时附加的文件清单当成 Prompt。之前以回退方式收录的图片，下次读取对应 session 时会自动改正。

如果 Codex 的 session 已经记录了图片结果（`image_generation_call` / `image_generation_end`，或新版 Codex 代码模式写出的 `item_completed` 中 `image_gen.generation` 条目），但标准 `generated_images` 文件没有真正写出来，GravityPort 会自动从 session 中恢复这张图片并正常入库。恢复结果先经过体积限制、base64 校验和真实图片格式检查，只暂存在 GravityPort 自己的私有目录，完成素材库 copy 后立即删除；session 里的任意 `saved_path` 不会因此获得额外文件读取权限。

运行期间 GravityPort 同时监听图片目录和 session 目录。session JSONL 首次建立索引后只读取后续新增的完整记录，不会在每次轮询时重新解析整份会话。watcher 不可用时仍有轮询兜底。GravityPort 不再把 `Documents\\codex`、当前 workspace 或任意项目目录当成 Codex 默认素材来源。

如果你以前改过 Codex 自己的存储根，应修改 Codex 的 `CODEX_HOME`，GravityPort 会跟随同一个根。`CODEX_GENERATED_IMAGES_DIR` 和 `CODEX_SESSIONS_DIR` 仍可作为显式高级覆盖，但它们不是新的默认规则。

GravityPort 不扫描 Downloads、桌面、Documents 或任意本地图片目录。原图在同一文件系统时优先硬链接入库，跨文件系统时才复制。

### 网页生图

Web Capture 是可选功能。使用 Desktop App 时，只需加载官方扩展并打开 GravityPort；扩展会自动发现 `127.0.0.1` 上的 GravityPort discovery 端口并配对。如果首选端口被占用，Desktop 与扩展会自动切换到备用端口。快捷键 Alt+Shift+M 切换「发现新图时自动入库」开关。

如果你从源码使用 `npm start` 启动独立 Web Runtime，则仍需手工配置：

```bash
GRAVITYPORT_WEB_CAPTURE_TOKEN='replace-with-a-random-secret' \
GRAVITYPORT_WEB_CAPTURE_ORIGINS='chrome-extension://replace-with-extension-id' \
npm start
```

Desktop 模式下扩展选项会自动得到实际 GravityPort 地址和 Token，通常无需手填。源码 Web Runtime 中，未配置 Token 时服务端保持禁用；来源不在精确白名单中时，跨来源请求会被拒绝。

扩展只向所配置的 `127.0.0.1` 或 `localhost` GravityPort 地址发送图片字节和页面来源信息。ChatGPT 在可用时还会发送匹配到的 Prompt/用户消息、会话/消息 ID 与模型信息；Gemini 仅保存生成图所属 `model-response` 前、同一局部消息结构里的最近可见 `user-query`；Flow 仅在同一可见媒体卡片有唯一「Reuse Prompt」控件时保存其相邻可见 Prompt；Google AI Studio 仅保存图片所在会话内、图片 Model 回合之前最近的页面可见用户 Prompt 回合。三者都明确标为未验证实际生图提示词。即梦只读页面自己收到的 `/mweb/v1/` 接口响应（从不修改请求），只自动收录扩展启动后新生成的记录，历史记录需右键手动保存；Midjourney 从出图页网格识别生成图，优先在后台带 Cookie 下载原图，拿不到时存预览图并标注 `media_variant: preview`，两站同样标为未验证实际生图提示词。Lovart 只读页面自己收到的两个对话历史响应和聊天 WebSocket 文字帧（从不修改请求，不读带登录令牌的连接地址），收 Agent 模式和图像模式新生成的图片，记改写后发给模型的提示词、你输入的原话、模型名、尺寸、底图和所属对话；第一次看到「自动入库」开着时记下时间，更早的历史图需右键手动保存。扩展不读取 Google 站点的会话接口、登录凭据、隐藏提示词、输入编辑器或模型思考；若图片先于可匹配 Prompt 完成渲染，只会对同一图片的局部关联信息进行有界重试。地址、Token 与自动采集开关保存在 Chrome 本地存储，不使用同步存储。完整边界见 [隐私说明](../PRIVACY.md) 和 [扩展指南](../extensions/chatgpt-web-capture/README.md)。

被可靠识别为生成输入的参考图会保存为“生成记录附件”，而不是独立素材：文件按内容 hash 去重，只绑定到同会话中随后产生的生成结果及其 recipe snapshot，不进入素材瀑布流、搜索、最近添加或素材总数。当前可靠自动识别以 ChatGPT 的上传输入为准；Flow、Gemini 不会仅凭页面先后顺序猜测参考关系。旧版已经入库的 `is_reference` 素材保持原样，GravityPort 不自动迁移或删除现有库内容。

### ChatGPT 桌面应用

ChatGPT 桌面应用（现在也承载 Codex）里聊天生成的图片不会写到本机磁盘，Codex 的 `generated_images` 和 session 里都没有，所以改由网页生图扩展代为收录。GravityPort 随 Codex 来源一起运行时，约每 10 秒查看一次 `<CODEX_HOME>/.codex-global-state.json`，只取桌面应用里聊天绑定的 ChatGPT 会话 ID 和每段对话最后一次提问的消息编号，据此判断哪段对话刚用过；进度记在素材库根目录的 `.chatgpt-desktop-sync.json`，只有会话 ID、时间、重试次数和那个编号的哈希，不保存提示词正文。第一次运行时，会对桌面应用里已有的对话各补查一次。

某个会话安静约 90 秒后，GravityPort 把它交给已配对、并勾选了「发现新图时自动入库」的扩展（0.15.33 起），一次一段。扩展先用 Chrome 里已登录的 ChatGPT 账号读一次这段对话：为此会向 `chatgpt.com/api/auth/session` 取一次访问令牌，只用于这一次读取，不保存，也不发送给 GravityPort。确认没有生成图的对话不会被打开；有生成图（或无法确认）时，才在一个最小化、不抢焦点的后台窗口里打开它，按普通 ChatGPT 网页的方式采集，完成后自动关闭窗口。每次活动最多尝试 3 次。

和在浏览器里重新打开旧对话一样，这种方式保存图片和你发送的消息；ChatGPT 自己给图片配的说明文字只有在浏览器里实时生成时才拿得到。收录的图片归入「智能分组」的 ChatGPT。需要 Chrome 正在运行、扩展已配对，且浏览器登录的 ChatGPT 账号和桌面应用一致；关闭自动入库即停止同步，设置 `GRAVITYPORT_DISABLE_BRIDGES=codex` 则 GravityPort 完全不读该状态文件（同时停用 Codex 图片导入）。详见 [隐私说明](../PRIVACY.md#chatgpt-desktop-app-conversations)。

### Grok Build CLI 媒体

服务运行时，GravityPort 只监听 `~/.grok/sessions/`（可用 `GROK_SESSIONS_DIR` 覆盖）。它只发现各会话目录下 `images/` 与 `videos/` 中的媒体，并读取同会话的 `chat_history.jsonl` 提取工具参数中的 Prompt、模型与工具名。

Prompt 优先级：仅在工具调用与 tool_result 能匹配到该媒体路径时使用工具参数 Prompt；匹配成功但工具未带 prompt 时，才对该条结果回退会话用户指令；孤儿媒体或无法匹配时标记为不可用。视频按原始文件归档与提供服务，不经 sharp/ffmpeg 转码；界面使用原生视频播放；要在系统文件管理器里定位文件，点检视器底部的「素材路径」（打不开时改为复制路径），右键「复制路径」只复制路径。

### 即梦桌面版

在即梦桌面版的设置里开启「自动保存到本地」后，GravityPort 会读取即梦自己的保存记录（macOS 为 `~/Library/Application Support/dreamina-desktop/local-outputs/`，Windows 为 `%APPDATA%\dreamina-desktop\local-outputs\`，可用 `MOSA_JIMENG_DESKTOP_DIR` 覆盖），只收记录里点名的图片和视频，不会扫描你选的保存文件夹，也不会修改即梦的任何文件。作品按即梦的会话或画布项目归入堆叠；桌面版不提供提示词，在网页版使用扩展时会按同一作品自动补上。macOS 第一次读取「下载」等受保护文件夹时系统会询问权限。设置 `GRAVITYPORT_DISABLE_BRIDGES=jimengDesktop` 可关闭这条收录通道。

### Cowart 画布

GravityPort 始终监听 Codex 根下的专用画布 `<CODEX_HOME>/cowart-data/mosa/`；未设置 `CODEX_HOME` 时就是用户默认的 `.codex/cowart-data/mosa/`。其他项目必须先在 Codex 中真实打开 Cowart 画布；GravityPort 从本地启动记录识别项目，验证 `<项目>/canvas/` 的画布标记后才加入允许列表并监听。

Cowart 快照可提供画布说明与来源，但不保证具有完整生图 Prompt。GravityPort 会保留这种差异，避免把画布描述误写成完整 Prompt。

## 界面与日常操作

以下说明对应现在的 GravityPort 界面（桌面版和源码 Web 界面是同一套）。

### 侧栏

左侧栏从上到下是「所有素材」「Pinterest」「待整理」「收藏」「回收站」，各自显示数量；下方是两个可折叠的分组区：「智能分组」按来源自动汇总素材（ChatGPT、Gemini、Flow、Google AI Studio、即梦、Midjourney、Lovart、Pinterest、Codex、Grok、Cowart，只显示有素材的来源），「我的分组」是你自己建的分组，旁边的加号可以新建。侧栏的 Pinterest 入口在未连接时标着「企业账号」：Pinterest 只允许读取企业账号的画板和 Pin，个人账号需先在 Pinterest 设置中免费转为企业账号（Pin 和关注者不变，也可随时转回），点进去的引导页和「设置 → 连接」里的 Pinterest 卡片都有「转换方法」链接。用企业账号在系统浏览器里授权一次，即可浏览自己的画板和 Pin；内容只在本机实时显示，不会存进素材库。这个视图里画廊工具栏、检视器、拖放导入和快捷键都不可用；在 Pin 上右键可以在查看器中打开、在 Pinterest 打开、打开来源网页、复制图片或复制 Pin 链接；复制图片只放进剪贴板，不会存进素材库。想把 Pin 存进素材库，或之后拿去 AI 生成当参考图，在 Pinterest 网页上右键图片选「保存图片到 GravityPort」：保存的是原图，来源记为这张 Pin 的页面，出现在智能分组「Pinterest」里。

### 画廊

顶栏「调整列数」可在 2、3、4、5、6、8 列之间切换，选择会记住，不选时按窗口宽度默认 4（窄窗 3 或 2）列。在空白处按住拖动即可框选，从卡片上按住 Shift 起拖是加选，拖到窗口边缘会自动滚动；「全选」用 ⌘A（Windows 为 Ctrl+A），结果过大时只选中前一部分并明确提示。多选后可以右键批量操作，或直接拖动整批卡片。键盘也能浏览：方向键按屏幕上的位置移到相邻卡片，回车打开大图（堆叠卡片则进入堆叠）；⌘F（Windows 为 Ctrl+F）或 `/` 跳到搜索框。

顶栏还有「类型与排序」菜单（素材类型：全部类型 / 图片 / 视频；排序：最新优先 / 名称排序，按钮上显示当前选择，筛了类型时显示如「视频 · 最新优先」）和「搜索素材」。搜索只匹配看得见的内容：文件名、ID、提示词、标签、分组、分类、风格、主题、用户指令、备注、模型名和来源名；搜索时堆叠会拆开，每张匹配的图单独显示。选中素材按 ⌘C（Windows 为 Ctrl+C）可以复制到访达 / 资源管理器；⌘[ ⌘]（Windows 为 Alt+← Alt+→）或鼠标侧键后退、前进，检视器开着时后退只关闭检视器；在堆叠里按 Esc 退出堆叠。导入没有对话框：把图片或文件夹拖进画廊即导入当前分组或堆叠，拖到侧栏分组名上直接导入该分组；Finder / 资源管理器里复制的文件（图片、视频）、浏览器复制的图片、截图也都可以按 ⌘V（Windows 为 Ctrl+V）或右键画廊空白处「粘贴」导入，在分组、堆叠里粘贴就进当前分组、堆叠，收藏等看不到新素材的视图会提示去「所有素材」里找；和库里内容完全相同的文件不会重复导入，会提示「已在素材库中」；长得几乎一样的图（缩放过、重新压缩、换了格式）照常导入，导入完成后再弹一份「导入结果」清单，逐张选保留还是删掉新的，新的一张更清晰时还可以换成它；导入到某个分组或堆叠时，如果这张图库里已经有了、在别的位置，清单里会问保留原位置还是移过来。不支持的格式会提示跳过数量。视频卡片显示视频开头的画面，右上角有播放标记。

### 检视器

单击卡片选中，右侧检视器显示它的信息；双击打开大图查看。检视器头部一行显示「类型 · 来源 · 日期」（例如「图片 · ChatGPT 网页版 · …」），下面是提示词区和标签：网页来源没有暴露原始生图提示词时会如实标注，不会编造。版本树列出这张图的生成记录：ChatGPT 会话里的图按对话轮次排列，默认显示当前图前后共三行，第二行写着「共 N 轮 · 当前第 n 轮」。这张图的版本树里有两张以上的图时，点「查看」（或在图片上右键选「查看版本树」）进入版本树画布：同一家族的图按轮次排开，实线是生成关系、虚线是建议关系；右栏可以确认或忽略建议、改关系类型、删除关系，也有「版本对比」和「版本历史」；从卡片边上的圆点拖到另一张卡片上即可新建关系，还可以设定稿、在图上标注修改要求、导出版本树。只有一张图可看（例如只有版本家族、没有生成记录）或图在回收站里时，「查看」照旧在检视器里展开全部行，以及「生成关系」「候选关系」「版本历史」和「版本对比」。

### 查看大图

双击卡片、右键「在查看器中打开」或点检视器里的「打开预览」进入大图。顶栏左侧「返回」回到画廊，右侧是「删除」和「隐藏详情 / 显示详情」。左右方向键或两侧箭头切换上一张 / 下一张；滚轮以指针位置缩放，放大后按住拖动平移，双击在「1:1」和「适合窗口」之间切换；键盘 `+` / `-` 缩放，`0` 适合窗口，`1` 原始尺寸。

底部缩放条浮在图片上方，从左到右是缩小、缩放百分比、放大、「适合窗口」、「1:1」和「全屏」。鼠标停住 2 秒后缩放条会淡出，移动鼠标、滚轮缩放或按缩放键就会重新出现；指针停在缩放条上或焦点在缩放条里时不会淡出。

「全屏」会收起侧栏、顶栏和检视器，让图片铺满窗口并重新适配大小；缩放条、左右箭头和提示条仍保留，按钮变成「退出全屏」。按 Esc 先退出全屏，再按一次 Esc 关闭大图。这是窗口内的全屏，不会把窗口切成系统全屏；关闭大图后，下次打开仍是普通模式。视频在大图里用原生播放器播放。

### 堆叠

把一张卡片拖到另一张上即可建堆叠或并入堆叠（放错可在 6 秒内撤销），多选后右键「堆叠所选」也可以。双击堆叠进入成员视图，「返回素材库」或后退键退出。堆叠内可以直接拖动卡片排序；右键「剪切」再在堆叠上「粘贴到此堆叠」（或堆叠空白处「粘贴」）可以把素材在堆叠之间搬移（⌘X / ⌘V，Windows 为 Ctrl+X / Ctrl+V）。右键「解散堆叠」只解除堆叠关系，不删除、不归档任何素材。也可以让 AI 助手通过 MCP 建堆叠、加图、改名、移出或解散，见下文「MCP 与接口」。

### 分组

在侧栏「我的分组」旁点加号新建分组，或在画廊空白处右键「新建分组」。把卡片拖到侧栏分组名上即可归组；卡片右键「添加分组」可选现有分组或「新建分组并移入」。右键分组名可以重命名、上移/下移、选分组颜色、看分组统计、导出分组或合并到其他分组；「删除分组」只删除分组本身，其中全部素材保留。

### 回收站

移入回收站的素材保留 90 天，卡片上显示剩余天数倒计时；删除后弹出的提示条上有「撤销」，6 秒内点一下就恢复原状。在回收站里右键可以「恢复」或「永久删除」，空白处右键可以「全选」和「清空回收站」（清空需确认，不可恢复）。把堆叠移到回收站时成员素材一起进入，从回收站恢复后堆叠关系和手动顺序自动重建。回收站视图顶栏还有「清空回收站」按钮；选中素材后按 Delete 或 ⌫ 也能移至回收站；和右键菜单一样，勾过「不再提醒」就不再弹确认。

### 设置

设置在左下角「用户中心」，分五页：「常规」（主题、显示素材名称、界面语言）、「存储」（素材库位置与存储类型，可「打开」或「修改」）、「连接」（「浏览器扩展」卡——显示扩展是否已连接、扩展版本、待重试数量和最近一次错误，可点「刷新」，卡上还有「后台收录」开关；「本机 AI 工具」卡——Codex、Grok、Cowart 画布各自是否在收录；「AI 助手（MCP）」卡——选 Claude Desktop、Claude Code 或 Codex，点「复制」得到现成配置，粘进对应客户端，重启 AI 助手，想先看一眼复制的是什么就点「查看内容」；Pinterest 连接卡片）、「反馈」、「关于」（版本信息、检查与下载更新、本版本更新内容）。在即梦网站上删除作品，不会影响 GravityPort 里已收录的素材。

### 反馈

「设置 → 反馈」里选择类型（问题 / 建议 / 其他），写正文（最多 5000 字），联系方式可选。「附上诊断日志」默认不勾选；勾选后可用「查看内容」看到将要发送的完整日志——路径中的用户名、令牌和邮箱已打码，可能含提示词的行会整行去掉。发送时会自动附上 App 版本、操作系统和芯片架构的摘要，正文和联系方式不会在后台被收集，只有点「发送」才提交。

## 检索与版本

- 图库使用缩略图，详情使用预览图，原图保持可访问。
- 旧版本导入、没有记录宽高的图片，会在服务启动后自动补齐尺寸并重新生成缩略图和预览图；尺寸缺失时，大图查看器也会按图片实际尺寸显示。只更新部分字段的元数据写入（HTTP `PATCH /api/assets/:projectId/:assetId`、MCP `asset_update_metadata`）不会清掉没提到的已记录尺寸；`business_fields` 只合并传入的键，值为 `null` 的键会被删除。
- 同一版本家族里有两个以上版本时，「版本历史」下方会出现「版本对比」（在版本树画布的右栏里；没有画布可看的图，在检视器「版本树」点「查看」展开后）：分别选「基准版本」和「目标版本」，两张图并排显示，并比较尺寸、提示词和版本变更说明；不同的行会高亮，缺失的字段显示为「—」。GravityPort 不会为了对比而推测生成事实。
- Stack 在图库中是一个逻辑节点：单击选择 Stack（检视器显示封面），双击进入 Stack；框选、Shift 范围选择、⌘ 点选和 ⌘A 都把 Stack 当作一张卡片，不会把封面素材误当成整个 Stack。离开 Stack 时会回到之前的画廊视图并恢复滚动位置。
- Stack Inspector 会跟随 Library revision 刷新成员和封面；后台新增、删除、
  恢复或调整 Stack 后不需要重新点选才能看到最新内容。库同步是增量的：一次
  变化只取回并更新受影响的卡片（SSE 携带变更详情，断线或页面恢复时按
  revision 差量补齐），不会因单条素材变化重新拉取整个已加载的图库窗口。
- 下一页预加载失败时，当前图库内容会保留，并停止自动连续重试；用户可以通过
  显示的“加载更多”操作显式重试。
- 界面中的版本树和版本对比只用于查看；创建子版本目前通过 MCP 的 `asset_version_create` 或对应的 HTTP 接口完成，必须填写 `version_change`。提供新的图片路径时保存真实新图，不提供时复制父图作为配方快照。
- 版本历史按稳定深度优先顺序展示，包含归档节点与所有分支。

## MCP 与接口

GravityPort 自带 MCP 服务，通过 stdio 通信，不额外占用端口。AI 助手接上后，可以直接搜索、查看和记录你的素材库。

### 桌面版（推荐）

桌面版安装包里已经带了 MCP 服务，不用装 Node，也不用下载源码：

1. 打开「设置 → 连接」，找到「AI 助手（MCP）」。
2. 选你用的客户端：Claude Desktop、Claude Code 或 Codex，点「复制」。复制的内容默认收起，点「查看内容」可以展开核对。
3. 粘贴或发送：
   - **Claude Desktop**：粘贴到 `claude_desktop_config.json`（Claude 设置 → 开发者 → 编辑配置）。文件里已有 `mcpServers` 的，只把 `gravityport` 这一段并进去。
   - **Claude Code**：复制的是一段发给 Claude Code 的话，里面带着 `claude mcp add-json …`（Windows 是 `claude mcp add …`）命令；发给它，它会在终端里运行这条命令，已有同名的 gravityport 会先移除。也可以只把命令复制出来自己在终端运行。
   - **Codex**：复制的是一段发给 Codex 的话，里面带着要写入 `~/.codex/config.toml` 的配置；发给它，它会写进去，已有 `[mcp_servers.gravityport]` 的会整段替换。也可以只把配置那段自己粘贴到文件末尾。
4. 重启这个 AI 助手。

配置里写的是 GravityPort 自己的可执行文件（以 `ELECTRON_RUN_AS_NODE=1` 运行 App 内的 `mcp/server.mjs`）和桌面版记录素材库位置的文件 `library-location.json`，而不是素材库路径本身。所以：

- 在「设置 → 存储」里挪过素材库也不用改配置，重启 AI 助手就会跟过去。挪库时如果 AI 助手开着，它会提示素材库已移动、请重启。
- GravityPort 不用开着；开着时两边同时读写同一个库也是安全的（SQLite WAL）。
- macOS 上请先把 GravityPort 拖进「应用程序」文件夹再复制配置；从「下载」或磁盘映像里直接运行时路径是临时的，设置里会提醒。App 更新后路径不变，配置不用重新复制。
- 还没打开过 GravityPort、或记录的素材库找不到（例如外接硬盘没接）时，MCP 服务照常启动、能列出工具，调用工具时回复原因（`LIBRARY_NOT_FOUND`），不会新建一个空库。打开 GravityPort 或接上硬盘后再调用就能用，不用重启 AI 助手。

### 从源码运行

先执行一次 `npm ci` 完成构建。以 Codex 为例，在 `~/.codex/config.toml` 中加入：

```toml
[mcp_servers.gravityport]
command = "node"
args = ["/absolute/path/to/gravityport/mcp/server.mjs"]
```

其他 MCP 客户端同样填写 `node` 和 `mcp/server.mjs` 的绝对路径即可，也可以用 `npm run mcp` 启动。推荐直接从「设置 → 连接」复制配置：它自带桌面版记录的素材库位置，挪库后不用改。手动配置且不设置环境变量时，MCP 会跟随桌面版当前使用的素材库；素材库被挪走后原位置不再有库，手动配置会因找不到库而报错，请重新从「设置 → 连接」复制。MCP 永远不新建素材库；要指定素材库，可在客户端配置的 `env` 里设置下面任一变量：

- `GRAVITYPORT_LIBRARY_DIR`：素材库的绝对路径，优先级最高。
- `GRAVITYPORT_LIBRARY_LOCATION_FILE`：桌面版的 `library-location.json`（macOS 在 `~/Library/Application Support/mosa/`），跟随桌面版里挪过的位置。

导入规则（桌面版和从源码运行相同）：AI 助手可以直接导入本地任意绝对路径下的单张图片（`asset_create`）或整个文件夹（`asset_import_folder`），无需在助手中弹窗确认；路径参数必须是本机绝对路径，相对路径、`file://`、`~` 开头和首尾带空格的路径会被拒绝并提示，素材库自己的文件夹和里面的文件也不能再导进来（`LIBRARY_INTERNAL_PATH`；唯一的例外是 AI 出图暂存文件夹，桌面版就是素材库里的 `imports/`，从那里导入是正常流程）。只导入支持的图片和视频格式，跳过符号链接，支持去重保护；单次文件夹导入最多 1000 个文件，导入后源文件夹保持不变。

MCP 工具都不再接受 `projectId` 参数：GravityPort 只有一个素材库，传 `default`（不分大小写）或空值时按没传处理，传别的值会收到 `PROJECT_ID_NOT_SUPPORTED` 提示；要分类请用分组（`group`）和标签（`tags`）。

MCP 工具包括：

```text
asset_create
asset_import_folder
asset_list
asset_search
asset_get
asset_provenance_export
asset_update_metadata
asset_attach_prompt
asset_trash
asset_restore
asset_duplicate
asset_version_create
asset_version_history
asset_recipe_history
generation_record
generation_list
generation_relation_record
generation_lineage
stack_create
stack_add_assets
stack_rename
stack_remove_assets
stack_dissolve
stack_get
stack_list
```

`asset_list` 和 `GET /api/assets` 支持 `limit` 与 `cursor` 分页，默认 100 条、最大 250 条；`GET /api/assets` 还可用 `createdAfter` / `createdBefore` 传入 ISO-8601 时间做包含边界的创建时间过滤。只写日期（如 `2026-11-07`）按本机那天零点算：`createdBefore: 2026-11-07` 即「7 号开始之前」，7 号当天创建的素材不含在内；带 `Z` 或 `±hh:mm` 的按其时区原样算，不带时区的日期时间也按本机时区算。

MCP 的 `asset_list` 和 `asset_search` 每张素材只返回精简摘要：固定字段 `id`、`file_name`、`media_kind`、`width`、`height`、`prompt_excerpt`（提示词前 80 个字，超出加 `…`）、`group`、`tags`、`rating`、`favorite`、`created_at`、`stack`（只有 `{ id, name }`，不在堆叠里就没有这个键）、`image_path`，素材上没有的值不出现这个键；返回顶层带 `total` 和 `next_cursor`（`asset_search` 也支持 `cursor` 翻页），`asset_search` 的查询回显最多 200 个字。`content` 文本第一行是可读汇总（共多少张、这页多少张，还有下一页时提示传 `cursor`），下面每张一行 `<id> · <file_name>`。`asset_list` 默认 20 条、最大 100 条。要看某张素材的完整资料（配方快照、调色板等）用 `asset_get`。

`asset_search` 面向 AI agent 的“视觉记忆”检索：可组合文本查询与 `createdAfter` / `createdBefore` 时间范围，按文字与创建时间检索素材。多个词是「且」的关系，命中素材要同时含有每个词，不支持 OR。本地视觉检索已移除；老客户端缓存的旧 schema 仍可能传 `visual: true`，这一参数会被接受并忽略，照常返回文本/时间检索结果，不会报错。

`asset_provenance_export` 导出 `mosa.provenance.bundle/1`，包含经过字段白名单/敏感字段清理的素材身份、内容摘要、Recipe 历史、Generation Events/Relations 和 verification level；同时生成一个 `com.azhuilab.mosa.provenance` C2PA assertion payload。导出的来源记录默认不包含提示词与用户原话（只有在调用时显式指定 `includePrompts: true` 才会包含，且提示词中若出现本机路径或操作系统用户名会被替换为 `[redacted]`）；任何情况下均不会带出本机文件路径和操作系统用户名。该 payload 明确标记为 `signed: false`：它只是交给 C2PA SDK/签名器的可移植声明数据，**不是**已经签名的 Content Credential，GravityPort 不会把未签名记录描述成经过 C2PA 验证的来源证明。

素材删除与恢复：`asset_trash` 将素材移入 App 的回收站（可在 90 天内通过 `asset_restore` 或在 App 回收站里恢复，90 天后自动清除），AI 助手在用户要求删除时使用；`asset_restore` 从回收站中恢复素材回图库。如果这张素材此刻正在 GravityPort 的检视器里看着，App 会先弹授权确认框问用户，60 秒内没有回应按不允许处理（任务 385）。

后端 `c2pa-export` 已提供真正的签名导出链路：它把上述 provenance 组装成 `c2pa.actions.v2` + GravityPort 自定义 assertion，通过外部 `c2patool` 写入**新的导出副本**，然后重新读取结果确认 GravityPort assertion 确实存在。开发测试模式可使用 c2patool 自带测试证书；生产模式禁止把私钥塞进 manifest 或环境变量，必须配置独立 subprocess signer。当前这仍是后端能力，尚未接入桌面 UI。

创建子版本时，使用 `asset_version_create` 并传入非空的 `version_change`；有新图时传入 `imagePath`（本机任意绝对路径都可以，和 `asset_create` 一样），不传则复制父图作为配方快照；需要读取某个素材的不可变配方快照历史时，使用 `asset_recipe_history`。

生成历史与素材版本是两套关系。`generation_record` 记录一次独立生成，即使输出图片已经被内容去重；`generation_relation_record` 只在有明确证据时记录 `edited_from`、`variant_of`、`derived_from` 或 `based_on`；`generation_lineage` 读取相连的生成图。普通 MCP 调用方不能把记录标成 `provider_verified`，该等级只保留给 GravityPort 直接接入并验证 provider 响应的受信集成。

堆叠：`stack_create` 把两张以上素材建成一个堆叠，可以指定封面（不指定就用第一张）和名字（最多 80 个字）；一张素材只能在一个堆叠里，有图已经在别的堆叠里时报 `ASSET_ALREADY_STACKED`，整次不生效。`stack_add_assets` 往已有堆叠里加图，`stack_rename` 改名，`stack_remove_assets` 把图移出堆叠（只剩一张时堆叠自动解散），`stack_dissolve` 解散堆叠；移出和解散都不删除、不归档素材，和在 App 里操作一样，被移出或解散的图之后不会再被自动堆叠。`stack_get` 查看一个堆叠里有哪些图，`stack_list` 按名字找堆叠。同一张图要出现在几个堆叠里时，先用 `asset_duplicate` 复制一份，再把副本放进另一个堆叠。`asset_get` 返回的素材带完整 `stack` 字段：在堆叠里时是 `{ id, name, count, is_cover }`，不在时是 `null`；`asset_list` / `asset_search` 的精简摘要里 `stack` 只有 `{ id, name }`，不在堆叠里就没有这个键；`asset_import_folder` 遇到库里已有的文件，会在 `duplicates` 里给出库里那张的 `assetId`。GravityPort 开着时，AI 助手建好的堆叠会直接出现在画廊里。

本地 HTTP 运行时同时提供：

```text
GET  /api/generations
POST /api/generations
POST /api/generation-relations
PATCH /api/generation-relations
DELETE /api/generation-relations
PATCH /api/generation-relation-candidates
GET  /api/generations/:generationId/lineage
```

`GET /api/generations` 可按 `project`、`asset`、`captureContext`、`providerToolCallId`、`providerGenerationCallId` 过滤。`PATCH /api/generation-relations` 可修正用户可管理的关系类型，`DELETE /api/generation-relations` 可解除错误关系；`provider_verified` 关系不能通过这些公共管理接口修改或删除。HTTP API 与 MCP 使用相同的 verification 规则。

资产检视器会把已确认的 Generation Relation 和“可能相关但尚未确认”的生成分开显示。ChatGPT Relation Resolver 会结合 conversation、生成先后、修改型提示词、参考图/provider asset 等信号保存 `relation_candidates` 和置信度，但不会仅凭这些线索自动写入版本树。用户可以在版本树画布右栏对建议关系点「确认关系」或「忽略建议」，也可以从一张卡片边上的圆点拖到另一张卡片上新建关系（右边的点拖出去，落下的那张是下一版；左边的点拖出去，落下的那张是上一版）；只有显式确认后才以 `user_confirmed` 关系进入生成谱系。被忽略的候选保留 dismissed 状态，后续解析不会反复建议同一对关系。Lovart 网页收录是例外：当新图使用的底图已在同一素材库里作为 Lovart 收录图片存在时，入库会按底图编号自动写入一条 `observed` 的「改自」关系，无需手动确认；这条关系可以改类型或删除，删除后不会再自动连回。点关系卡上的缩略图可以选中那张图；非 `provider_verified` 的关系在右栏选了新类型就保存，「删除关系」会先确认一次；`provider_verified` 关系显示「已由来源平台验证，无法修改」。

## 健康检查与维护

服务运行后，可查看当前存储、桥接状态和自动发现的画布。除 `/api/health`、`/api/web-capture` 等少数公开端点外，所有接口（包括 GET 读取和 `/library/` 下的媒体文件）都要带客户端凭据；浏览器界面经 POST /api/client-session 换取 cookie，命令行则直接带头：

```bash
curl -sS -H "x-mosa-client-token: <客户端凭据>" http://127.0.0.1:43517/api/library-path
curl -sS -H "x-mosa-client-token: <客户端凭据>" http://127.0.0.1:43517/api/bridges
curl -sS http://127.0.0.1:43517/api/health
curl -sS -H "x-mosa-client-token: <客户端凭据>" http://127.0.0.1:43517/api/cowart-canvases
curl -sS http://127.0.0.1:43517/api/web-capture
```

`/api/bridges` 中的 `lastError` 为空或 `null` 表示没有最近桥接错误；`webCapture.enabled` 只有在配置了 Token 和扩展来源后才为 `true`（Desktop 会自动配置，因此 Desktop 下通常为 `true`）。服务停止时不会丢失已经归档的素材，但新的 Codex、Grok、网页生图或 Cowart 媒体不会即时自动收集。

迁移、校验、派生图修复、端口冲突和恢复边界见 [operations.md](operations.md)。

## 数据安全

- 不要手工修改 `mosa.db`、迁移状态、版本关系或派生图任务。
- 不要为强制重试而删除原 JSON、`legacy-json-backup` 或数据库。
- 不要为了抢占端口直接终止未知服务。
- 不要放宽 Codex 来源目录或 Cowart 画布发现目录。
- 不要提交或公开 Web Capture Token、真实 Prompt、会话标识、页面 URL 或个人素材路径。

更多当前功能与配置请参阅仓库根目录的 [README.md](../README.md)。
