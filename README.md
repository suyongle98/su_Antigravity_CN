# su_Antigravity_CN

> 100% 独立洁净室实现的 **Antigravity 零依赖中文汉化工具**（Windows）。  
> 只要本机已安装 Antigravity，**无需安装 Python，也无需额外安装 Node.js**，双击即可完成安全汉化与一键还原。

---

## 核心特性

1. **真正零外部依赖**：优先直接复用 `Antigravity.exe` 内置的 Node.js 运行时（`ELECTRON_RUN_AS_NODE=1`），并在不可用时自动回退至系统 `node`。
2. **安全可逆、防降级**：
   - 自动写入/刷新官方纯净原版备份 `app.asar.bak`（官方升级后再次汉化会自动刷新备份，彻底避免“还原即降级”）；
   - 所有补丁带唯一标记，100% 幂等可重入；
   - 写入前执行 **V8 `--check` 静态语法门禁** + **ASAR 闭环 SHA-256 回读自校验**；
   - 关闭旧进程时严格按安装路径过滤并排除自身进程链，重启时自动清除 `ELECTRON_RUN_AS_NODE`。
3. **克制精准、重点攻克报错**：
   - **全中文统一术语**：`Agent`→`智能体`、`Workspace`→`工作区`、`Sandbox`→`沙箱`、`Artifact`→`产物`、`Prompt`→`提示词`；
   - **保留行业通用英文技术词**：`Git`、`PR`、`Diff`、`CLI`、`API`、`MCP`、`SSH`、`WSL`、`OAuth`、`Passkey`、`Token` 等不强行翻译；
   - **重报错覆盖**：原生启动致命报错、语言服务器超时/崩溃、WSL 初始化、全部 14 种 SSH 错误码、麦克风/组织登录权限弹窗、Passkey 选择器、证书安全详情及前端动态报错。
4. **物理安全隔离**：前端 DOM 引擎绝不触碰用户输入、代码编辑器、AI 对话正文、思考链正文、`document.title`、`aria-label` 与 `value`，并内置高频突变熔断保护。
5. **内置开发态漏翻采集器**：默认关闭，方便随 Antigravity 新版本快速增量补全词典。

---

## 快速使用

### 下载压缩包（开箱即用）

1. 前往 **[Releases 页面](https://github.com/suyongle98/su_Antigravity_CN/releases/latest)** 下载最新的 `su_Antigravity_CN-v1.1.0-win.zip`（直链：[点击下载 v1.1.0](https://github.com/suyongle98/su_Antigravity_CN/releases/download/v1.1.0/su_Antigravity_CN-v1.1.0-win.zip)）。
2. 解压到任意文件夹（无需安装 Python 或 Node.js）。

### 方式一：双击菜单（推荐）

直接双击项目根目录的 **[`一键汉化.bat`](./一键汉化.bat)**，按中文菜单提示操作：

- `[1]` 一键汉化 Antigravity（自动防降级备份并安全重启）
- `[2]` 一键还原官方原版（字节级一致，具备防降级保护）
- `[3]` 查看当前版本、汉化与备份状态
- `[4]` / `[5]` 开启或移除 AI 中文回复全局规则（`~/.gemini/GEMINI.md`）
- `[6]` 手动指定自定义安装路径

### 方式二：命令行

```powershell
# 查看状态
.\launcher.ps1 status

# 一键汉化（不自动重启可加 --no-restart）
.\launcher.ps1 apply

# 一键还原官方原版
.\launcher.ps1 restore

# 手动指定安装目录
.\launcher.ps1 apply --path "C:\Users\你的用户名\AppData\Local\Programs\Antigravity"
```

---

## 开发与增量维护

### 1. 词典质量门禁

```bash
node scripts/lint-dict.mjs
```

自动校验全部词典的 JSON 格式、正则语法、术语统一性（禁止混用禁用译法）、保留英文白名单及重复冲突。

### 2. 扫描官方新版原生与前端文案（洁净室门禁）

```bash
# 扫描官方原版 app.asar 原生菜单/弹窗/报错
node scripts/scan-native.mjs --asar "<官方未汉化 app.asar 或 app.asar.bak>" --out native-scan.json

# 扫描官方 language_server.exe 内嵌 React 前端 UI 文案
node scripts/scan-frontend.mjs --out frontend-scan.json
```

> 扫描器内置洁净室校验：若目标 ASAR 已包含汉化补丁，会自动拒绝扫描，保证仅从官方英文原版提取文案。

### 3. 前端漏翻采集器（DevTools 控制台）

在汉化后的 Antigravity 界面打开开发者工具控制台：

```js
// 开启采集
window.__AGY_I18N__.enableCollector()

// 正常浏览各个设置页、弹窗或触发报错后，一键导出未命中英文短语（自动按 ui / errors 分类并尝试复制到剪贴板）
window.__AGY_I18N__.exportMissing()

// 查看统计 / 关闭采集
window.__AGY_I18N__.getStats()
window.__AGY_I18N__.disableCollector()
```

### 4. 运行单元测试

```bash
node --test tests/*.test.mjs
```

---

## 项目结构

```text
su_Antigravity_CN/
├── 一键汉化.bat              # 纯 ASCII 双击入口
├── launcher.ps1              # PowerShell UTF-8 中文菜单 + 内置运行时探测
├── src/
│   ├── constants.mjs         # 项目常量与幂等注入标记
│   ├── asar.mjs              # 零依赖 Electron ASAR 读写 + 4MB 分块 SHA-256 + 闭环自校验
│   ├── env.mjs               # 安装探测、并发锁、精确查杀进程、V8 语法门禁、原子替换
│   ├── patcher.mjs           # 幂等补丁器（preload/右键/菜单/托盘/更新器/原生报错）
│   ├── cli.mjs               # 核心 CLI 流水线（apply / restore / status / ai-chinese）
│   └── runtime/
│       └── dom-engine.js     # 前端 DOM 翻译引擎 + 物理隔离 + 漏翻采集器
├── dict/
│   ├── glossary.json         # 术语规范 + 英文保留白名单
│   ├── ui.json               # Web 前端核心界面词典
│   ├── errors.json           # 前端/通用报错专用库
│   └── native.json           # 原生菜单、托盘、弹窗与报错静态替换
├── scripts/
│   ├── scan-native.mjs       # 官方原版 ASAR 原生文案扫描器
│   └── lint-dict.mjs         # 词典术语一致性与格式自动质检
├── tests/                    # 单元测试（ASAR 往返、补丁幂等性、DOM 引擎物理隔离）
├── LICENSE                   # CC BY-NC-SA 4.0 许可协议
└── README.md
```

---

## 开源协议与署名要求

本项目采用 **[CC BY-NC-SA 4.0（知识共享 署名-非商业性使用-相同方式共享 4.0 国际许可协议）](./LICENSE)** 开源发布。

- **允许**：自由使用、复制、修改、二次开发并重新发布。
- **禁止盈利（NC）**：严禁将本项目或基于本项目的衍生版本用于任何商业用途或盈利行为（包括付费售卖、打包进付费课程/付费工具等）。
- **必须署名（BY）**：任何分发或修改发布版本均须清晰标明原作者 **su** 与原项目 **su_Antigravity_CN** 的贡献，并说明所作修改。
- **相同方式共享（SA）**：基于本项目修改后的衍生作品必须继续采用 **CC BY-NC-SA 4.0** 协议开源发布。
