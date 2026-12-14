# OpenHuman

把「人工判断」包装成一个标准的模型服务商。

仓库：<https://github.com/OpenHumanIntelligence/OpenHI>

对客户端来说，它就是一个跑在本机的推理服务：说 Ollama 的 `/api/*`、OpenAI 的 `/v1/*`、DeepSeek 的 `/chat/completions`，也认 Anthropic 的 `/v1/messages`。换 base_url 就能接，SDK 一行不改。

差别只有一个：token 不是采样出来的，是值守台上的人写出来的。

## 适用场景

- AI 处理不了、必须人来判断的问题，需要一条**无缝切换**的通道（客户端只改 base_url）
- 智能客服 / 工单 / 售后的**人工兜底**，但要保持下游系统对「模型」的调用方式不变
- Wizard-of-Oz 原型验证：先用人跑通产品链路，接入方式与真实模型完全一致
- 人工标注即服务：把人的回答以标准 API 的形态交付给标注流水线

## 快速开始

需要 Node.js 22.5 或以上（用到了内建的 `node:sqlite`），**无第三方依赖**，不用 `npm install`。

```
双击  启动服务.exe     ← 前台跑服务，Ctrl+C 停止
双击  值守台.exe       ← 值守界面（服务没起会自己在后台拉起来）
```

两个 exe 是原生程序，用来替代原来的 `.bat`：自动找 node（同目录 `runtime\node.exe` → PATH → 注册表 → 常见安装路径），路径带空格或中文都不会出问题。

启动后控制台会打印：

```
Ollama 客户端     http://127.0.0.1:11434
OpenAI / DeepSeek http://127.0.0.1:11434/v1
Anthropic         http://127.0.0.1:11434
AI 聊天页         http://127.0.0.1:11434/chat   （走服务端代理）
值守面板          http://127.0.0.1:11434/panel  （需要令牌）
面板令牌          xxxxxxxx
API Key           sk-xxxx...

公开 API 端口     http://127.0.0.1:11435/v1     （仅 API · 强制密钥）
```

### 两个端口

| 端口 | 提供什么 | 鉴权 |
|---|---|---|
| **11434** | 全部：模型 API + 值守面板 + AI 聊天页 + IM 回调 | 按 `authMode`（默认宽松，Ollama 客户端免 key） |
| **11435** | **只有模型 API**，面板 / 聊天页 / IM 一律 404 | **永远强制密钥**，和 DeepSeek / OpenAI 一样 |

11435 是给外部客户端用的：拿它做 frp 或端口映射，不用操心把值守台一起暴露出去，也不用担心有人白用。密钥在面板「设置 → API 密钥」里新建，创建后直接复制给客户端。

两套协议都支持，客户端填 `http://host:11435/v1`（OpenAI）或 `http://host:11435`（Ollama / Anthropic）。

不需要第二个端口就把 `server.publicPort` 设成 `0`。

面板要令牌；聊天页不需要，它由服务端代为调用，密钥不出服务端。

## 协议覆盖

四个协议都按官方规范实现，不是只有 `/chat` 一个端点。

### Ollama 原生（NDJSON）

| 端点 | 覆盖内容 |
|---|---|
| `GET /` · `HEAD /` | `Ollama is running` |
| `/api/version` | 版本号 |
| `/api/tags` | 模型列表，含 `size` / `digest` / `details` |
| `/api/ps` | 运行中模型，含 `expires_at` / `size_vram` / `context_length` |
| `/api/show` | `license` / `modelfile` / `parameters` / `template` / `model_info` / `capabilities`；`verbose:true` 附带 `tensors` |
| `/api/chat` | `stream` / `think` / `format` / `keep_alive` / `images` / `logprobs`+`top_logprobs` / `options.num_predict` / `tools`；返回 `done_reason` 与全套纳秒计时字段 |
| `/api/generate` | `raw` / `suffix` / `system` / `template` / `options` / `think`；返回真实结构的 `context` token id 数组 |
| `/api/embed` | 批量输入、`truncate`、`dimensions` |
| `/api/embeddings` | 老式单条向量 |
| `/api/pull` `/api/create` `/api/delete` `/api/copy` `/api/push` | 含 `stream:false` 的单对象返回；`create` 支持 `from` 继承已有模型 |
| `/api/blobs/:digest` | 404（不存 blob） |

### OpenAI `/v1/*`（SSE）

- `/v1/chat/completions`：`n`、`logprobs` / `top_logprobs`、`stop`、`response_format`、`stream_options.include_usage`、`tools` / `tool_choice` / `parallel_tool_calls`、`max_completion_tokens`、`seed`、`user` / `metadata` / `store` / `service_tier`
- `/v1/completions`：`echo`、`suffix`、`best_of`、`logprobs`
- `/v1/responses`：`input`（字符串 / 消息数组 / function_call 项）、`instructions`、`tools`、`max_output_tokens`，流式事件 `response.created` → `output_text.delta` → `response.completed`
- `/v1/moderations`、`/v1/embeddings`（`encoding_format:"base64"`、`dimensions`）
- `/v1/models`、`/v1/models/{id}`
- 每个响应都带 `x-request-id` 与 `x-ratelimit-*`

### DeepSeek

- `/chat/completions`（无 `/v1` 前缀）：`reasoning_content`、`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`、`completion_tokens_details.reasoning_tokens`
- `/beta/completions`：FIM 补全（`prompt` + `suffix`），响应 id 以 `fim-` 开头
- `/user/balance`：余额结构，接了密钥配额时反映剩余 token
- `/models`

### Anthropic `/v1/messages`（SSE）

- 强制 `anthropic-version` 头与 `max_tokens`（缺失按官方规范报 400）
- `system` 字符串或 block 数组、`tools` / `tool_choice`（auto / any / tool / disable_parallel_tool_use）、`thinking`（`type:enabled` + `budget_tokens`）、`stop_sequences`、`top_k`、`metadata.user_id`
- 事件序列：`message_start` → `ping` → `content_block_start` → `delta`（`text_delta` / `thinking_delta` / `signature_delta` / `input_json_delta`）→ `content_block_stop` → `message_delta` → `message_stop`
- `usage` 带 `cache_creation_input_tokens` / `cache_read_input_tokens` / `service_tier`
- `/v1/messages/count_tokens`、`/v1/models`（`limit` / `after_id` 分页）、`/v1/models/{id}`

未实现的端点（`/v1/audio/*`、`/v1/images/*`、`/v1/files*`、`/v1/batches*`、`/v1/fine_tuning*`、`/v1/assistants*`、`/v1/threads*`、`/v1/vector_stores*`）会返回明确的 `unsupported_endpoint`，而不是笼统 404。

### 多模态输入

图片和文件会从请求里抽出来，随消息一起出现在值守台上：图片显示缩略图（点击看大图），文件显示可下载的卡片。

| 协议 | 图片 | 文件 |
|---|---|---|
| Ollama `/api/chat` | `messages[].images`（裸 base64 数组） | — |
| Ollama `/api/generate` | 顶层 `images` | — |
| OpenAI `/v1/chat/completions` | `content[].image_url`（data URL 或 http URL） | `content[].file`（`file_data` / `url`） |
| OpenAI `/v1/responses` | `input_image` | `input_file`（`file_data`） |
| Anthropic `/v1/messages` | `image` block（base64 / url） | `document` block（base64 / text / url） |

几点约束：

- 附件以 data URL 跟着 prompt 落进 SQLite，**单件超过 8MB 只保留名称/类型/大小，内容不入库**，面板会标成「内容未保留」
- `file_id`（需要 `/v1/files` 上传接口）不支持，只有内联的 `file_data` 能识别
- 正文只保留文本，图片/文件不会在正文里留下 `[图片]` 这类占位符——它们由附件区单独呈现；队列摘要里则会带上标记，方便一眼看出这条请求带了什么
- `prompt_tokens` 里图片按 780 折算，文件按 base64 长度粗估（封顶 4096），与真实服务商同一量级

## 接入方式

### Ollama

```bash
# Ollama 客户端本来就不发 key，宽松模式下直接可用
curl http://127.0.0.1:11434/api/chat -d '{
  "model": "deepseek-chat",
  "messages": [{"role":"user","content":"帮我判断这个线上故障"}],
  "stream": true
}'

OLLAMA_HOST=127.0.0.1:11434 ollama run deepseek-chat "..."
```

### OpenAI SDK

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:11434/v1", api_key="sk-...")
resp = client.chat.completions.create(
    model="deepseek-chat",
    messages=[{"role": "user", "content": "这段日志是什么问题"}],
    stream=True,
)
```

### DeepSeek 官方 SDK 形态

```python
client = OpenAI(base_url="http://127.0.0.1:11434", api_key="sk-...")
# deepseek-reasoner 会先用 reasoning_content 吐思维链，再吐正文
```

### Anthropic SDK

```python
import anthropic

client = anthropic.Anthropic(base_url="http://127.0.0.1:11434", api_key="sk-...")
msg = client.messages.create(
    model="deepseek-reasoner",
    max_tokens=1024,
    thinking={"type": "enabled", "budget_tokens": 2048},
    messages=[{"role": "user", "content": "..."}],
)
```

## API 密钥

`设置 → API 密钥` 里管理，也可以直接调面板接口。每把密钥可单独设置：

| 项 | 说明 |
|---|---|
| 模型白名单 | 只允许调这些模型，越界返回 404 `model_not_found` |
| RPM | 每分钟请求上限，超了 429 + `retry-after` |
| token 配额 | 累计消耗上限，用尽后 402 `insufficient_quota` |
| 启用/禁用 | 禁用后立刻 403 |

新建时**留空自动生成**（`sk-` + 48 位随机十六进制），也可以**手动指定**：填什么用什么，方便把已有系统里的密钥直接搬过来。手动指定要求 8–128 位、不含空格、只用可见 ASCII，重复会返回 409。

> 早期版本生成的 `sk-oh-...` 密钥继续有效，不会因为格式变化失效。

### 模型元数据

`/api/tags`、`/api/ps`、`/api/show` 里的 `size`、`parameter_size`、`quantization_level`、`block_count`、`embedding_length` 和 `tensors` 是**互相对齐**的，不会出现"671B 的模型只有 4.2 GB"这种一眼假的数据。

`size` 默认按 `参数量 × 量化位数` 推算（张量形状也是同一套架构生成的，合计能对上声明参数量）。想对齐某个真实模型的体积，可以在面板「模型」页的**文件大小 GB** 里直接指定，留空恢复自动推算。

面板只改大小不会动 `params` / `quant` / `family`——这几项从接口改。

**两种鉴权模式**：

- `optional`（默认）：没带 key 或 key 认不出时按匿名放行 —— 否则 Ollama 这类不发 key 的客户端根本连不上；已知但被禁用/过期/超配额的 key 仍然会被拒
- `strict`：必须带一把有效密钥，错误体按协议格式返回（OpenAI 的 `error.type`、Anthropic 的 `type:error`、Ollama 的 `error` 字符串）

接受的头部：`Authorization: Bearer`、`x-api-key`、`api-key`、`x-goog-api-key`、`?api_key=`。

用量按请求结束时的实际 token 记到密钥上，面板里能看到次数与 token 累计。

## 值守台

左侧是待答队列。点一条，中间会显示完整的对话上下文、system 提示、工具清单和请求参数（含来源密钥）。

**system 消息单独成条**：不管它来自 OpenAI 的 `system` 角色消息，还是 Anthropic / Ollama 的顶层 `system` 字段，都会以琥珀色气泡显示在最上方；两者同时存在时只显示消息本身，不会重复。右侧检查器里也常驻一块「System 提示」，方便随时对照。

**写回答 → 发送**。系统按模型该有的节奏把字吐出去：先等一段首 token 延迟，然后一小块一小块地流，句子结束会顿一下，停顿时长随标点变化。客户端看到的和真实推理服务没有区别。

| 快捷键 | 作用 |
|---|---|
| `Enter` | 发送（保持连接，后面还能继续追加） |
| `Shift+Enter` / `Ctrl+Enter` | 换行 |
| `Ctrl+Shift+Enter` | 发送并结束输出 |

右上角 ☀/☾ 切换浅色 / 深色主题，选择存在 localStorage，刷新后保持。

### 真流式输入

输入框上方有个 **真流式** 开关。打开后不需要点发送：**敲进去的字就是输出**，每 80ms 把增量推进队列，客户端那边跟着一个字一个字地出现。手动发送按钮会隐藏，快捷键行为不变（`Enter` 确认这一段并清空，`Ctrl+Shift+Enter` 收尾）。

真流式只支持追加：已发出的内容不能回删或中间插入，否则本地文本与服务端对不上，编辑器会退回上一个已发送的状态并提示。

**输入法兼容**：组词（拼音还没上屏）期间不发送，`compositionend` 上屏后才把整段算作增量；组词时按 `Enter` 是选字，不会误发。

### 正文 / 思考通道

输入框上方的两个 tab 决定这段文字走哪个通道。切到「思考」时，内容以 `reasoning_content` / `thinking` / `thinking_delta` 输出，正文留空。

tab 始终可切。模型没声明 `thinking` 能力时，「思考」会弱化显示并提示「客户端可能忽略思考内容」——能力声明只影响提示，不阻止操作。

### 三个输出通道

| 通道 | 说明 |
|---|---|
| 正文 | 走 `content` / `delta.content` / `text_delta` |
| 思考 | 走 `reasoning_content` / `thinking` / `thinking_delta`（Anthropic 侧只在 `thinking.type=enabled` 时出现） |
| ＋工具 | 手工构造一次 tool call，参数是 JSON，会按各协议的格式分片流出 |

### 结束与中断

- **结束输出**：缓冲里剩的字会先吐完，然后正常收尾（`done:true` / `finish_reason:"stop"`）
- **中断**：客户端立刻收到错误，连接断开，面板记一笔审计

有工具调用时自动置 `finish_reason: "tool_calls"`（Anthropic 侧是 `stop_reason: "tool_use"`）。

客户端传的 `stop` / `stop_sequences` 由会话层真实执行：命中就截断，跨分片的序列也不会漏（内部保留 `maxLen-1` 个字符的尾巴）。`max_tokens` / `num_predict` 到顶时 `finish_reason` 变 `length`。

### 多人值守

面板右上角是在线值守头像。两个人同时开着面板时，**先动手的人独占这个请求**：

- 谁先接单（或直接开始输入）谁就拿到所有权，队列里标出接管人
- 其他人再往里写会被服务端拒绝，提示「已被 XXX 接管」，输入框同时被禁用
- 点提示条上的「抢管」可以强制接手（会二次确认，审计里记一笔 `takeover`）
- 自己接了单但还没开始写，可以点「释放」把请求退回队列，让给别人
- **中断不受锁限制**——它是安全阀，谁都能强停一个卡死的请求

锁按**稳定身份**判断（面板是 cookie 会话 id，IM 是 `tg:<chatId>` / `qq:<uid>`），不是按显示名，所以两个人同名也不会互相误伤。

已经开始输出后不能再「释放」（那会让客户端卡在半截），要么继续写完，要么中断。

## 拟真参数

`设置 → 拟真节奏`，改完即时生效：

| 参数 | 默认 | 作用 |
|---|---|---|
| 基础输出速度 | 46 tok/s | 主流模型的中文吐字速度 |
| 速度抖动 | 18 | 每次生成稍微快慢不一 |
| 首 token 基础延迟 | 380 ms | 从**请求到达**开始算 |
| 每 prompt token 增加 | 2.1 ms | 长上下文 prefill 更久 |
| 句子停顿 | 150 ms | 句号/换行后的停顿基准 |
| 自动保活 | 开 / 15 s | 排队或等人输入时按协议发心跳（SSE 注释行 / Anthropic `ping` / Ollama 空 delta），避免客户端空闲超时断开 |

首 token 延迟从请求到达那一刻开始计时，所以值守人十分钟后才接单，客户端看到的 TTFT 就是十分钟——如果在乎这个数字，就早点接。

## 模型

`设置 → 模型` 可以增删改。每个模型有：

| 字段 | 作用 |
|---|---|
| `name` | 客户端看到的名字（`deepseek-chat`、`llama3.1:8b`） |
| `display` | 面板里显示的名字 |
| `family` | 架构名，`/api/show` 里 `general.architecture` 和 `*.context_length` 的前缀 |
| `params` | 参数量，如 `8B`、`671B/MoE-37B`，决定自动推算的文件大小和层数/维度 |
| `quant` | 量化方式，如 `Q4_K_M`、`F8_E4M3`、`F16`，决定每个参数占多少字节 |
| `context` | 上下文长度，影响 `/api/show` 和面板里的占用比 |
| `rate_mult` | 输出速度倍率，小模型调快、大模型调慢 |
| `size_gb` | 文件大小。留空按 `参数量 × 量化位数` 推算；填了就按填的报 |
| `caps` | `completion` / `tools` / `thinking` / `vision`，决定面板显示哪些通道 |
| `persona` | 给值守人看的人格说明，不发给客户端 |

`params` + `quant` 是元数据的源头：`/api/tags` 的 `size`、`/api/show` 的 `parameter_count` / `block_count` / `embedding_length` / `tensors` 全都由它们推导，互相自洽。想让某个模型看起来像别的尺寸，改这两个（或直接指定 `size_gb`）即可。

默认预置 6 个。客户端通过 `/api/tags` 或 `/v1/models` 看到的列表就是这里启用的模型。

> 只传部分字段的写入接口会与已有记录合并，不会把没传的字段冲成默认值。

## 通知通道

`设置 → 通知通道`，新请求可以推到 Telegram / QQ（OneBot v11，如 NapCat）/ 企业微信群。

- **Telegram**：双向。`/a <短码> 文本` 追加正文，`/f <短码>` 结束，`/b <短码>` 绑定后直接发文本，`/q` 看队列
- **OneBot**：双向。把事件上报指向 `http://<本机IP>:11434/im/onebot`（HTTP POST），回复方式同上
- **企业微信**：只能推送（群机器人的固有限制），回复要回面板

改完通道配置需要重启服务。

## 配置

`data/config.json`（首次启动自动生成，含面板令牌与默认密钥）：

```jsonc
{
  "server": {
    "port": 11434,          // 主端口：API + 面板 + 聊天页
    "host": "0.0.0.0",      // 走 frp/反代时改成 127.0.0.1，只接受本机连接
    "publicPort": 11435,    // 只出 API、强制密钥；0 = 关闭
    "authMode": "optional", // 仅作用于主端口：optional | strict
    "anonRpm": 0,           // 匿名客户端每 IP 每分钟上限，0 不限
    "trustProxy": false,    // 在 frp/nginx 后面时打开，才会读 X-Forwarded-For
    "apiKey": "sk-...",  // 首次启动自动生成并写入
    "maxInflight": 32       // 并发超限直接 429，和真实服务商一样
  },
  "panel": { "token": "...", "localOnly": false },
  "sim": {
    "...": "见上文",
    "keepAlive": { "enabled": true, "interval": 15000 }
  },
  "queue": {
    "requestTimeout": 600000,
    "stallTimeout": 240000   // 接单后这么久没有任何输出就释放，避免客户端一直挂着
  },
  "db": {
    "retentionDays": 30      // 历史请求保留天数，0 = 永久保留；附件会让库长得快
  },
  "chat": {
    "enabled": true,         // AI 聊天页开关
    "rpm": 60                // 每个 IP 每分钟上限，0 不限
  },
  "im": { "telegram": {}, "onebot": {}, "wecom": {} }
}
```

环境变量可以覆盖：`OPENHUMAN_PORT`、`OPENHUMAN_HOST`、`OPENHUMAN_API_KEY`、`OPENHUMAN_PANEL_TOKEN`。

`data/config.json` 里有面板令牌和默认 API Key，**不要提交到版本库**（`.gitignore` 已排除整个 `data/`）。

## 对公网发布（frp）

服务本身不提供 TLS，**不要直接把 11434 暴露到公网**。

### 选哪种 frp 代理类型

| 类型 | 需要域名 | TLS | 真实客户端 IP | 适用 |
|---|---|---|---|---|
| `tcp` | 否 | 无 | **拿不到** | 临时调试、没有域名 |
| `http` | 是 | 无（明文） | 有 | frps 前面还有一层 nginx/Caddy 做 TLS |
| **`https` + `https2http`** | 是 | **有**（证书放本机 frpc） | 有 | **推荐**，不用额外装 nginx |

`http` / `https` 类型会自动给请求加 `X-Forwarded-For`（frp 服务端用 Go 的 `SetXForwarded()`，把真实 IP **追加**在客户端自带值的后面）；`tcp` 类型是裸端口转发，没有 HTTP 层，什么都加不了。

### frps.toml（公网服务器）

```toml
bindPort = 7000
vhostHTTPSPort = 443
auth.method = "token"
auth.token = "换一个强口令"   # 不设这个，任何人都能往你的 frps 注册隧道
```

### frpc.toml（跑 OpenHuman 的机器）

**指向 11435，不要指向 11434。**

```toml
serverAddr = "你的公网 IP"
serverPort = 7000
auth.method = "token"
auth.token = "换一个强口令"

[[proxies]]
name = "openhuman-api"
type = "https"
customDomains = ["api.example.com"]

[proxies.plugin]
type = "https2http"
localAddr = "127.0.0.1:11435"
crtPath = "/etc/frp/cert.pem"
keyPath = "/etc/frp/key.pem"
hostHeaderRewrite = "127.0.0.1"
```

客户端填 `https://api.example.com/v1`，带上面板里新建的密钥即可。

指向 11435 之后，公网能碰到的只有模型 API：面板、聊天页、IM 回调在这个端口上都是 404，`authMode` 也不再影响它（永远强制密钥）。11434 留在内网给面板和本地 Ollama 客户端用。

配套只需要改一项：

```json
{ "server": { "trustProxy": true } }
```

`trustProxy` 打开后，服务从 `X-Forwarded-For` 取真实客户端 IP，而且**只取最右边那一条**——frp 会把真实 IP 追加在客户端自带值的后面，取最左边等于信任客户端伪造的值。同时只信任来自本机（loopback）的代理头，外网直连伪造无效。

如果坚持把 **11434** 直接暴露出去，那就还得加：`authMode: strict`（否则匿名请求直接进队列）、`panel.localOnly: true`（挡掉值守台）、`chat.enabled: false`（否则陌生人能消耗值守人的时间）。所以更推荐用 11435。

### 只有 IP 没有域名？

用 `tcp` 类型：

```toml
[[proxies]]
name = "openhuman-api"
type = "tcp"
localIP = "127.0.0.1"
localPort = 11435
remotePort = 18443
```

客户端填 `http://你的公网IP:18443/v1`。代价：

- **明文传输**，密钥和对话内容在公网上裸奔
- 拿不到真实客户端 IP，所有请求在面板里都显示 127.0.0.1，按 IP 限流失效（只能靠密钥的 rpm 限流）
- 公网端口会被扫描，务必给密钥设 rpm 上限

改了 `launcher` 之外的配置不用重启，面板里保存即生效；`host` 和 `port` 需要重启。

## 目录

```
启动服务.exe            控制台启动器（找 node、转发 Ctrl+C）
值守台.exe              无窗口启动器（必要时后台拉起服务，再用 Edge app 窗口开面板）
server.js               入口与路由（协议分发 + 统一鉴权）
src/
  env.js                配置加载
  auth.js               API Key：校验、限流、配额、记账
  db.js                 SQLite（node:sqlite，WAL，含自动补列）
  tokenizer.js          token 估算与流式切块
  session.js            拟真引擎：首字延迟、速率、停顿、stop/max_tokens、结束
  queue.js              队列、接管、超时、取消
  protocols/
    ollama.js           /api/* 全量端点
    openai.js           /v1/* 与 DeepSeek 专有端点
    anthropic.js        /v1/messages 事件序列
  panel/api.js          面板 REST + SSE
  im/index.js           通知通道
public/panel/           值守台前端
public/chat/            AI 聊天页前端（调用 /chat/api 服务端代理）
scripts/smoke.js        全协议自测
tools/launcher.cpp      两个 exe 的源码
data/                   config.json、openhuman.db、launcher.log、server.log（运行时生成，已 gitignore）
```

## 自测

服务跑着的时候：

```
node scripts/smoke.js <面板令牌>
```

11 组用例、60+ 项断言：元信息、Ollama 流式 / 非流式·context·stop、OpenAI 流式+工具、多候选 n=2+logprobs、Anthropic 头校验与 stop_sequences、`/v1/responses` 事件序列、DeepSeek 余额与 FIM、密钥严格/宽松模式与模型白名单、以及补齐后的各类元信息端点。每条用例都会真的建请求、模拟值守输入、校验客户端收到的字节。

## 打包分发

双击 `打包.bat`，产物是工作区根目录的 `OpenHI.7z`（找不到 7-Zip 时自动退回 zip）。

用的是**白名单**：只拷运行必需的文件，`data\`、`.workbuddy\`、`.git\` 一律不进包。

| 进包 | 说明 |
|---|---|
| `server.js` `package.json` `README.md` `自测.bat` | 入口与文档 |
| `src\` `public\` `scripts\` `tools\` | 源码、页面、自测脚本、启动器源码 |
| `启动服务.exe` `值守台.exe` | 启动器 |

| 不进包 | 原因 |
|---|---|
| `data\` | 数据库（全部问答记录）+ `config.json`（面板令牌、API Key） |
| `.workbuddy\` | 项目记忆与 AI 会话数据 |
| `.git\` `*.7z` `*.zip` | 版本库与归档 |

打包前后会做两道检查：包内出现 `.db` 文件直接中止；用当前真实的令牌和 API Key 去比对包内所有文本文件，命中就中止。这样即使以后配置被误拷进源码目录，也不会被打进包里。

`data\` 不随包分发——首次启动会自动生成。所以收包的人拿到的是干净的实例，没有你的历史记录和密钥。

## 重新编译启动器
两个 exe 由 `tools/launcher.cpp` 编译，需要 MinGW-w64（`g++` 在 PATH 里）：

```
g++ -O2 -municode -static -o 启动服务.exe tools/launcher.cpp -lws2_32 -lshell32 -ladvapi32
g++ -O2 -municode -mwindows -DMODE_PANEL -static -o 值守台.exe tools/launcher.cpp -lws2_32 -lshell32 -ladvapi32
```

第一个是控制台子系统（CUI），第二个是窗口子系统（GUI），靠 `-DMODE_PANEL` 切换入口点。

## 已知行为

- **TTFT 偏大**：没有人接单时请求会一直挂着（这是排队）。真实原因写在面板里，别指望它自己变小。
- **端口占用**：机器上已有 Ollama 在跑 11434 时启动会失败，改 `server.port` 或先停掉 Ollama。
- **重启丢队列**：请求是内存里的会话，重启后未完成的请求全部断开。已完成的记录留在 SQLite 里。
- **token 数是估算**：`prompt_tokens` / `completion_tokens` 用近似分词算的，量和真实服务商在同一量级，但不是精确值。
- **`logprobs` 是构造的**：结构与区间合理，但不是真实采样概率。
