# dsh-zotero

本地 Zotero、arXiv、书目 REST、索引发现与期刊分区五条通道，形态是**十六个命令行程序**，外面包一层
**一个**工具。同一套核心同时适配 **DSH** 与 **OpenCode（V2）** 两个平台：`dsh/` 与 `opencode/`
各是一个薄适配层，程序、目录发现、白名单、执行与输出处理都在 `core/channel-core.mjs` 里只有一份。

## 一个工具，十六个程序

安装后它挂一行，注册**一个**工具 `zotero`：

- 不带参数 → 返回十六个程序各自的用途与一条可照抄的示例；
- 带 `program` + `args` → 用 `execFile` 直接跑那个程序（**不经过 shell**：无需引号、无通配、无管道），
  返回 `exit <code>` 加程序自己的输出。

常驻成本是一个工具 schema（约 150 token/请求），不是十六个。程序本身的参数、拒绝语义与退出码都没有
搬进工具——它们仍属于程序自己。

模型怎么知道它存在：一行 `description` 常驻在工具表里。不调用它的请求不为那十六个程序付费。

> 与 npm 上的 `dsh-zotero` 无关：那个是另一套实现（30 个常驻工具 + Sources 面板），本包是
> `@beibingyangliuying/dsh-zotero`，两者可以并存。

## 两种使用方式

| 场景 | 怎么用 |
|---|---|
| 任何 profile（含标准模式） | 装了本包就有 `zotero` 工具，agent 自己发现 |
| `dsh-autoresearch` 预设 | 该预设的 isolation 屏蔽了本工具，用 discipline 正文里的 `{{presetTools}}/x.mjs` 命令（零常驻） |

preset 用 `import.meta.resolve('@beibingyangliuying/dsh-zotero/tools-dir')` 取 helper 目录；
`exports` 里显式声明了 `./tools-dir` 与 `./tools/*`，不声明就 `ERR_PACKAGE_PATH_NOT_EXPORTED`。

## DSH 安装

```console
dsh plugin --profile web add github:beibingyangliuying/dsh-zotero#v0.5.1
```

它是 `dsh-autoresearch` 的 **peer**（pnpm 不允许 git 解析的子依赖），所以先装它、再装 preset。

DSH 侧的对外契约没有变：入口仍是 `exports["."]`（现在指向 `dsh/plugin.js`），
`dsh-autoresearch` 仍经 `import.meta.resolve('@beibingyangliuying/dsh-zotero/tools-dir')` 取 helper
目录，CLI 协议不变。

## OpenCode 安装与使用（V2）

OpenCode 侧是一个 **server 插件**：桌面版与 CLI 各自连接的本地服务里都会加载它，不需要 GUI/TUI
部分，也不引入 Skills、MCP 服务或常驻上下文。注册的工具与 DSH 侧完全同名同义：`zotero`，
无参数返回十六个程序的目录，带 `program` + `args` 执行对应程序。

插件入口是同一个包的 `./server` 导出（`opencode/plugin.js`）。OpenCode 按 `exports` 里的
`server` 子路径找到它；DSH 仍走 `"."`，互不干扰。

### 安装方式

本地项目（开发或单机使用），在项目的 `opencode.json(c)` 里：

```jsonc
{
  "plugins": ["D:/path/to/dsh-zotero"]
}
```

发布到 npm 之后（正式分发，需作者确认后执行 `npm publish`）：

```console
opencode plugin add @beibingyangliuying/dsh-zotero
```

或直接从仓库安装（无需先发布）：

```console
opencode plugin add github:beibingyangliuying/dsh-zotero#v0.6.0
```

三种方式加载的都是同一个 `./server` 入口；打包产物（`npm pack`）里包含 `core/channel-core.mjs`、
`opencode/plugin.js` 与全部 `tools/`，适配层用包内相对路径取共享核心，不依赖开发工作区才有的路径。

### 配置：Node 从哪里来

十六个程序是 Node 脚本。DSH 内核跑在 Node 上，`process.execPath` 就是 Node；OpenCode 的独立
可执行文件（Bun 编译）里 `process.execPath` 指向它自己，**不是 Node**。因此适配层不假设这一点：
它按 `ZOTERO_NODE` 环境变量 → 当前进程若为 Node → PATH 上的 `node` → Windows 标准安装目录的顺序
找一个 Node（≥ 20），找到后缓存。找不到时工具明确报错并提示设置 `ZOTERO_NODE`，不会盲跑。
一般机器上 PATH 里有 `node` 即无需任何配置。需要指定时，给启动 OpenCode 的进程设环境变量
（值为 Node 可执行文件的绝对路径；无效值会直接报错而不是静默回退）：

```console
# PowerShell
$env:ZOTERO_NODE = "C:\Program Files\nodejs\node.exe"
opencode
```

### 权限与取消

- 读调用直接执行；**写调用**（args 含 `--write` 或 `--wait`）先经 `ctx.permission.assert`，
  action 为 `zotero-write`。没有规则时与 DSH 行为一致（直接放行）；owner 可以配置规则把写
  设为 ask/deny，拒绝会以 `Tool.Error` 传回给模型，不会静默吞掉。
- 取消：用户停止调用时，平台信号传到子进程；被停的**写**报 exit 3（"可能已经写入，先读再重试"），
  与超时语义一致，不会被盲目重试。
- 工具权限与其他插件（如 OMO Slim）共存：本插件只注册一个工具，不改动 agent、模型或别人的工具。

### 卸载

- 配置安装：从 `opencode.json(c)` 的 `plugins` 里删掉该条目（或加 `"-dsh-zotero"`）。
- `opencode plugin add` 安装的：`opencode plugin remove @beibingyangliuying/dsh-zotero`。

### 平台差异一览

| | DSH | OpenCode |
|---|---|---|
| 入口 | `dsh/plugin.js`（`exports["."]`，cordis `apply`） | `opencode/plugin.js`（`exports["./server"]`，V2 `setup`） |
| 注册方式 | `ctx.tools.register` | `ctx.tool.transform(editor.add)` |
| 写操作门控 | 无（程序自己 dry-run） | `ctx.permission.assert`（action `zotero-write`） |
| Node 来源 | `process.execPath`（内核即 Node） | 解析器：`ZOTERO_NODE` → PATH → 标准目录 |
| 取消 | `exec.signal` 透传 | `context.signal` 透传，语义相同 |

## helper

| 文件 | 用途 |
|---|---|
| `zotero-read.mjs` | 检索、读条目、批量读、按类型枚举整类记录、批注进检索证据、参考文献对账、全文切片、合集与标签、DOI 查询（零命中时回查登记处标题）；每条结果附 `zotero://` 深链 |
| `zotero-write.mjs` | 新增条目（DOI / arXiv / 手工字段 / 笔记），默认 dry run |
| `zotero-edit.mjs` | 字段、作者表与标签编辑（可批量，也可按每条各自的取值走 plan 文件）、单条记录删除（附件是永久删除，先列出要抹掉的文件）、回收站记录连文件永久清掉、回收站恢复、改笔记、删库级标签 |
| `zotero-remark.mjs` | 只换 remark 那一行，必须背出旧值 |
| `zotero-section-note.mjs` | 分节笔记（最大的一块，`--batch` 一次写多条） |
| `zotero-collection.mjs` | 合集增删改与归档、保存搜索管理 |
| `zotero-export.mjs` | 引用格式化与导出（含 CSV、`--output` 落盘） |
| `zotero-pdf.mjs` | PDF 大纲、抽取与渲染（无书签时按正文标题行给候选） |
| `zotero-link-attachments.mjs` | 存储附件转链接附件 |
| `zotero-attach.mjs` | 把一个文件挂到一条条目上：默认只链接原地文件，`--into-base` 先复制进 base 附件目录 |
| `zotero-ensure.mjs` | 启动 / 探测本地 Zotero |
| `arxiv.mjs` | arXiv 检索（自己的查询语法） |
| `metadata.mjs` | 书目 REST：标识符、venue、计数、核验（连摘要一起给） |
| `scholarly.mjs` | 多索引融合发现 |
| `scholarly-read.mjs` | 开放获取全文读取 |
| `journal-rank.mjs` | 期刊分区 |

四个不对外暴露为程序的模块：`zotero-local-api.mjs`（本地 API 共享层）、`zotero-attachments.mjs`
（附件写入共享层）、`scholarly-sources.mjs`（来源形状）、`refusal.mjs`（共享失败输出）。`tools/owner/zotero-link-snippet.js` 是给 Zotero 端用的
脚本片段，不在这里执行。

## 开发

```console
npm install
npm test          # 跑 tools/ 下全部 *-selftest.mjs（含 OpenCode 适配层的离线自测）
npm run test:list # 只看会跑哪些
npm run smoke     # 内核升级后先跑这个
```

OpenCode 适配层的自测在 `tools/tests/opencode-plugin-selftest.mjs`：V2 注册契约、目录与白名单、
写操作经 `permission.assert`、退出码/截断/超时/取消、无 shell 传参（含带空格与中文的路径）、
以及 Node 查找（`ZOTERO_NODE`、PATH 回退、非 Node 的 `execPath`）。全部离线，不需要 Zotero、
网络或 OpenCode 在跑。

端到端验证（需要 OpenCode 与模型可用）：建一个独立测试项目，`opencode.json(c)` 的 `plugins`
指向本仓库（或 `npm pack` 解包后的目录），然后：

```console
opencode run --auto "Call the zotero tool with no arguments."
opencode run --auto "Call the zotero tool with program 'zotero-read' and args ['--item-type','journalArticle','--limit','1']."
```

第一条验证目录，第二条验证只读通道（Zotero 没开时它报库不可用，属于环境状态而非移植失败）。

`smoke`（`tools/dev/smoke-kernel.mjs`）走三步：声明 `engines.dsh` 是否接受当前 DSH 版本、目录是否仍列全
16 个程序、以及一条只读的 `zotero-read` 是否真的答得回来。第一步是离线算术，它只说 bundle **应该**能加载；
能不能加载由内核裁定——跑完再去 `plugin_manager list_bundles` 看那行 `error` 是否为 null，并且**重启**
内核（工具表在启动时固化，改完 manifest 不重启是看不到的）。第三步要 Zotero 在跑，没开时打印 `SKIP`。
改 `engines.dsh` 之前可以先用 `--dsh-version <版本> --range <候选范围>` 问一句。

多数测试是离线的：不需要 Zotero 实例、网络或 DSH 在跑。需要外部 I/O 的部分把 I/O 作为参数注入，
或通过 `ZOTERO_LOCAL_API` 指向测试自己起的 stub。少数端到端测试要一个正在运行的 Zotero（以及
arXiv/Crossref 的网络）：连不上时它们打印 `SKIP` 并计为通过，所以 Zotero 没开的机器上 `npm test`
也是绿的。`pdfjs-dist` 与 `@hyzyla/pdfium` 是惰性依赖：只有 `zotero-pdf.mjs` 的 `--extract`、`--outline`、
`--render` 会加载它们，装坏了也只影响这三条路径——缺失时报「未安装」并给出装回它们的
`npm install --prefix <包目录>`，不会以 `ERR_MODULE_NOT_FOUND` 起不来。

## 许可证

MIT。见 [LICENSE](LICENSE)。
