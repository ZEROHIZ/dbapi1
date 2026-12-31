# Bug 修复经验总结

## 1. 问题描述：账号泄露导致系统无限排队 (Account Leak)

在使用账号池（Pooled accounts）进行 API 请求时，发现系统运行一段时间后，所有请求都会卡在“等待队列”中，不再真正向大模型后端发送请求，后台日志持续显示 `[AccountManager] 暂无空闲账号，请求进入队列`。

## 2. 根本原因分析

在实现“跨账号重试逻辑”时，代码逻辑出现了 **重复锁定 (Double Lock)** 的错误：

```typescript
// --- 错误逻辑示意图 ---
// 1. 循环外锁定了一个账号
account = await AccountManager.acquireToken('chat'); 
isPooled = true;

while (attempt < maxRetries) {
    try {
        if (isPooled) {
            // 2. 循环内又锁定了一个账号（覆盖了上一个变量，但上一个账号在管理器中仍是 BUSY）
            account = await AccountManager.acquireToken('chat'); 
        }
        // ... 执行业务 ...
        // 3. 释放账号（只释放了最后锁定的那一个）
        AccountManager.releaseToken(account.token);
    } catch (err) {
        // ... 释放账号 ...
        AccountManager.releaseToken(account.token);
    }
}
```

每个请求都会锁定 2 个账号，但只会释放最后 1 个。这导致账号池中的账号数量迅速被耗尽，状态全部变为永久的 `BUSY`，从而引发系统性死锁。

## 3. 经验与教训

### A. 资源分配与释放必须成对且唯一
在编写涉及“资源池”（如数据库连接池、账号池、线程池）的代码时，必须严格检查 **Acquire (获取)** 和 **Release (释放)** 的配对关系。
- 尤其是在带有 `while` 或 `for` 的重试循环中，资源获取应**仅存在于循环内部**，或者在循环外获取后由循环多次复用（但不应在内外各获取一次）。

### B. 观察“状态机”异常
当发现系统出现“明明有资源却提示资源耗尽”的情况时，第一时间怀疑 **资源泄露 (Resource Leak)**。
- 本案例中，通过查看 `statusCounts` 发现 `idle` 为 0，而 `busy` 占据了所有账号，尽管当时并没有正在进行的请求。

### C. 谨慎对待状态覆盖
如果一个变量（如 `account`）被重新赋值，要检查旧值所代表的资源是否已经妥善处理。在异步操作中，这种覆盖往往是由于重构代码时未删除旧逻辑片段导致的。

## 4. 改进措施

- **代码审计**：在合并涉及资源操作的 PR 时，重点检查循环体的内外边界。
- **监控增强**：建议在管理后台增加一个“重置所有账号状态”的按钮，用于紧急情况下强制清除 `BUSY` 锁。
- **超时保护**：在 `AccountManager` 中，可以为 `BUSY` 状态设置一个“最大锁定时间”（TTL），如果超过 10 分钟未释放则自动强制释放。

---

## 5. 管理后台交互卡死与状态同步异常 (Admin UI Freeze)

### 问题现象
在“账号管理”页面点击“启动”或“停止”按钮后，页面操作逻辑发生紊乱：
1. 其他操作按钮（编辑、清除、暂停）变得无法点击。
2. 按钮状态（如从“启动”变为“停止”）需要手动刷新页面才能显示。
3. 统计分析页面在该操作后无法加载出数据。
4. 控制台报错 `ReferenceError: currentPageDesc is not defined`。

### 根本原因
1. **Vue 实例挂载崩溃**：在 `admin.html` 的 Vue 逻辑中，遗漏了某些响应式变量（如 `currentPageDesc`）的声明。由于 Vue 3 在遇到未定义变量引用时可能会中断渲染循环，导致后续的 UI 逻辑和生命周期挂钩无法正常执行。
2. **图标库冲突与 DOM 阻塞**：Lucide 图标库在动态渲染（特别是与 Vue 的 `v-html` 或频繁更新的列表结合）时，由于异步加载图标，可能会导致 DOM 重绘冲突，表现为 UI 线程瞬间阻塞，使用户感觉“卡死”。
3. **缺乏自动状态同步**：操作请求成功后，前端未主动触发 `fetchAccounts()` 或 `fetchStats()` 请求，导致本地数据与后端实际状态脱节。

### 经验与教训
- **Vue 开发规范**：所有在模板中使用的变量，必须在 `setup()` 或 `data` 中显式初始化，即使初始值为 `null` 或空字符串。
- **使用原生 SVG 替代字体/第三方图标库**：对于高频操作的 UI 界面，优先使用内嵌 SVG 字符串，以消除第三方库带来的副作用和渲染延迟。
- **操作后的主动刷新机制**：在执行完“启动/停止”等改变后端状态的操作后，务必在 `.then()` 回调中添加数据重刷逻辑，确保 UI 能够即时响应状态变更。
- **前端错误监控**：管理后台这类单页应用，一定要打开控制台查看是否有未捕获的 Reference Error，这通常是导致 UI 操作失效的首要原因。
83: ### 根本原因
84: 后端 `ModelManager` 仅提供了一个 `getModels()` 方法，该方法统一过滤了所有未启用的模型。管理后台路由直接复用了这个过滤后的方法，导致管理界面也只能看到“启用中”的模型。
85: 

---

## 6. 模型管理不可见性问题 (Model Management UI Visibility)

### 问题现象
当某个模型被禁用（`enabled: false`）后，在管理后台的模型列表中彻底消失，导致管理员无法找回或重新启用该模型。

### 根本原因
后端 `ModelManager` 仅提供了一个 `getModels()` 方法，该方法统一过滤了所有未启用的模型。管理后台路由直接复用了这个过滤后的方法，导致管理界面也只能看到“启用中”的模型。

### 经验与教训
- **区分业务数据与管理数据**：系统内部逻辑（如 AI 调用）应使用过滤后的“活跃”数据集，但管理界面（Admin UI）通常需要访问“全量”数据集以支持启用/禁用等状态转换操作。
- **状态可见性原则**：任何可以被禁用的实体，在管理系统里都必须有一个“查看已禁用”的入口，否则会造成数据“永久丢失”的错觉。

### 改进措施
- **后端接口分层**：将 `ModelManager` 的方法拆分为 `getEnabledModels()` (业务用) 和 `getAllModels()` (管理用)。
- **UI 交互优化**：在列表页增加“启用/禁用”一键开关和“状态筛选标签页”。

---

## Bug #5: 批量添加渠道时命名拆分错误

**日期**：2026-03-16

### 问题描述
批量添加多个 Token/Key 时，系统会将每个 Key 创建为独立的渠道并追加序号（如 `22-1`, `22-2`, `22-3`），而用户期望的是一个渠道 `22` 下包含多个 Key。

### 根本原因
`AccountManager.addAccount` 在批量模式下，将渠道名拼接了序号 (`${name}-${index}`)，导致每个 Key 看起来是独立渠道。缺少"备注"字段来区分同一渠道下的不同 Key。

### 修复方案
- 批量添加时，所有 Key **共享同一个渠道名称**，不再追加序号。
- 新增 `remark` 字段（如 `Key 1`, `Key 2`），用于区分同渠道下的不同 Key。
- 渠道列表中显示备注，方便用户识别。

### 经验与教训
- **层级关系要清晰**：渠道是逻辑分组单位，Key 是具体的认证凭据。不应将两者混为一谈。
- **批量操作要保持一致性**：批量创建的实体应共享父级属性（名称），而不是自动拆分为独立实体。

---

## Bug #6: Vue 3 响应式解构导致查询参数丢失

**日期**：2026-03-16

### 问题描述
在模型管理界面中，当用户修改“公开调用名”(Model ID) 并保存时，后端没有如期触发 ID 的修改，而是直接新增了一个模型，或者报错未找到原模型。即便发送了网络请求，URL 上的 `?oldId=` 始终为 `undefined` 或空。

### 根本原因
Vue 3 的 `setup(props)` 和组合式 API 中，试图用普通变量（非 `ref` 或非 `reactive` 属性）保存页面组件的状态（例如 `let originalModelId = ''`），并在异步或子方法中引用它。当双向绑定的表单执行回调时，由于非响应式变量的值引用丢失或发生遮蔽，拼接到 URL 上的 `oldId` 变为 undefined 导致后端无法识别“旧模型 ID”，进而执行了普通的 `addModel` 操作而不是重命名（删除旧的，添加新的）。

### 修复方案
将原本的普通变量声明改写为真正的响应式代理 `const originalModelId = ref('')`，并且在赋值时严格使用 `originalModelId.value = m.id`。

### 经验与教训
- **Vue 3 组合式 API 陷阱**：凡是需要在模板事件或异步请求中被读取的组件级状态缓存，必须使用 `ref` 包裹，切勿使用普通的 `let` 或 `const`。只有被挂载并且响应式的变量，才能在后续的交互中安全保留并传递正确的值。

---

## Bug #7: 模型隐式同步覆盖原配置缺陷

### 问题描述
在添加“渠道”时，如果在“支持模型”的输入框里填写了一个系统库（`ModelManager`）中**已经存在**的模型，系统的隐式同步函数（`syncModels`）会直接用默认值覆盖并重写原来的 `backendModel`, `type` 等配置，导致模型管理里的高级设置丢失。

### 根本原因
`AccountManager.syncModels` 中仅仅构造了一个全新的 `ModelConfig` 并调用 `addOrUpdateModel`。而 `addOrUpdateModel` 中使用了对象展开语法 `{ ...existing, ...config }`，这导致新传入的硬编码属性（如 `type: "chat"`）彻底覆写了持久化的旧属性。

### 修复方案
在 `syncModels` 中，首先通过 `ModelManager.getModelConfig(id)` 获取此模型当前是否已存在。在通过 `addOrUpdateModel` 同步时，利用空值合并或逻辑或操作符，**优先保留 existing 里的值**。并且确保对于**全新**的模型，将其 `backendModel` 默认值设置为它的 `id`，以满足用户的期待（避免空映射带来困扰）。
```typescript
{
   ...
   backendModel: existing?.backendModel || id,
   type: existing?.type || "chat"
}
```

### 经验与教训
- **防覆盖保护与增量更新**：在使用展开语法合并对象时，必须极为小心右侧配置对象的“副作用”。隐式自动生成实体的逻辑必须设计为“增量补充模式”，在任何情况下都不能静默覆盖用户手动更改过的重要设置。
---

---

## Bug #8: 模型名称包含 / 时被错误分割

**日期**：2026-03-16

### 问题描述
用户反馈在渠道管理页面添加模型时，模型名称如 `MiniMax/MiniMax-M2.5` 会被错误地分割成 `MiniMax` 和 `MiniMax-M2.5`。这是由于系统在处理模型列表、提供者列表和同步逻辑时，误将 `/` 作为了分隔符。

### 根本原因
前端 `admin.html` 和后端 `account-manager.ts`、`model-manager.ts` 中多处使用了 `split(/[,，/]/)` 这种正则分割逻辑。原本意图是支持英文逗号、中文逗号和斜杠作为分隔符，但忽略了斜杠在某些厂商（如 MiniMax, DeepSeek）的模型正式名称中是合法的组成部分。

### 修复方案
将所有涉及模型 ID 和提供者列表处理的分割逻辑从 `split(/[,，/]/)` 修改为 `split(/[,，]/)`。
- 仅支持英文逗号 `,` 和中文逗号 `，` 作为分隔符。
- 允许模型名称中包含斜杠 `/`。

### 经验与教训
- **分隔符选择要谨慎**：在定义配置项的分隔符时，必须确保分隔符本身不会出现在合法的配置值中。
- **尊重厂商命名规范**：不同 AI 厂商的模型命名风格各异，包含斜杠、点、中划线等特殊字符非常常见。不可主观臆断。
- **全栈一致性**：这类涉及前后端传递和解析的逻辑，必须在全链路（Frontend, Route, Manager, Persist）保持分割策略完全一致。

---

## Bug #9: 请求/响应载荷在日志中缺失

**日期**：2026-03-16

### 问题描述
管理员在排查 API 响应问题（如 `indexOf of undefined`）时，发现日志中仅记录了请求方法、路径、耗时和状态码，完全缺失了具体的请求数据（DATA）和返回内容（REPLY），导致无法准确定位是哪个字段或接口返回引起的问题。

### 根本原因
`server.ts` 中的 `#requestProcessing` 方法在记录日志时，仅提取了 `request.method` 和 `request.url`，并未将 `request.body` 和 route handler 返回的 `response.body` 写入 `logger`。

### 修复方案
在 `#requestProcessing` 中增加以下逻辑：
- 在调用业务路由前，如果 `config.system.requestLog` 开启且 `request.body` 不为空，记录 `DATA: ...`。
- 在业务路由返回后，如果 `config.system.requestLog` 开启且 `response.body` 存在，记录 `REPLY: ...`（对象会自动 JSON 序列化）。

### 经验与教训
- **可观测性是调试的基石**：全链路的 Trace 必须包含核心数据（Payload），尤其是在处理像 AI 接口这种协议复杂、非结构化输出多的场景。
- **日志脱敏与截断**：由于请求/响应可能包含大段 Base64（如图片/视频），在记录 Payload 时必须确保底层的 `logger` 或清洗函数（如 `sanitizeLogString`）已经具备了自动屏蔽 Base64 和截断超长字符串的能力，防止日志文件瞬间爆满或由于过长字符串导致日志分析工具崩溃。
---

## Bug #10: OpenAI 代理路由账号泄露 (OpenAI Proxy Account Leak)

**日期**：2026-03-16

### 问题描述
用户反馈如果只有 1 个账号，第一个请求处理完后，第二个请求一直处于排队中，且对应的账号显示一直处于“繁忙”中。

### 根本原因
在 `chat.ts`、`images.ts` 和 `video.ts` 的路由处理逻辑中，针对 `isPooled`（池化账号）逻辑，如果账号类型属于 `openai`（第三方兼容渠道），系统调用 `openaiProxy` 后直接返回了 response，但**遗漏了调用 `AccountManager.releaseToken(account.token)`**。这导致该账号的状态被锁定为 `BUSY` 且永远不会恢复，后续请求因此无法获取到可用账号而进入无限排队。

### 修复方案
在所有涉及 `openaiProxy` 调用的地方，确保先等待（await）请求完成，显式调用 `releaseToken` 释放账号后，再返回结果。

```typescript
if (isPooled && account.type === 'openai') {
    const result = await openaiProxy.proxyChat(request.body, account);
    if (isPooled) AccountManager.releaseToken(account.token); // 确保释放
    return result;
}
```

### 经验与教训
- **资源生命周期管理**：在使用“获取-释放”模式（Acquire-Release）管理资源时，务必检查所有的退出路径（包括正常返回和异常抛出）。
- **统一模式优于分散逻辑**：不同类型的账号（原生/代理）共用一套排队逻辑时，应确保它们在资源回收阶段的行为完全一致。
- **重代码审视**：在进行“最小代码修改”时，不能只关注 API 调用，还要审视配套的状态管理逻辑。

---

## 11. 视频生成同步轮询超时问题 (Video Generation Polling Timeout)

**日期**：2026-03-17

### 问题现象
视频生成接口在同步模式下，由于硬编码的轮询超时时间（180s）较短，导致在视频生成较慢时经常出现超时报错。用户无法根据实际需求调整等待时间。

### 根本原因
在 `src/api/controllers/video.ts` 的 `pollForVideoResult` 函数中，超时时间被硬编码为 `180000` ms。同时，管理后台缺乏对该参数的配置项。

### 修复方案
---

## Bug #12: 图生图URL上传失败 + 图文对话图片不可见

**日期**：2026-03-21

### 问题描述
1. 图生图传入字节CDN链接时，服务端返回"参考图上传失败"（错误码 -2001）
2. 图文多模态对话时，图片无法被AI识别（上传静默失败，AI回复"看不到图片"）；另外 `models.json` 中缺少 `doubao` 模型条目导致 chat 路由返回 404

### 根本原因
1. **图生图 URL 403**：`images.ts` 的 `uploadFile` 在通过 `axios.get` 下载远程图片时，没有携带浏览器 `User-Agent`/`Referer` 等 headers。字节跳动 CDN 对无 UA 的请求直接返回 403 Forbidden，导致下载失败，进而"参考图上传失败"。
2. **图文对话图片上传失败**：`chat.ts` 的 `acquireUploadAuth(refreshToken: string)` 函数将纯字符串 `token` 直接传给 `request(method, uri, context: AccountContext)`，但 `request()` 期望第3个参数是 `AccountContext` 对象。当字符串被当作对象访问时，`context.token` 为 `undefined`，导致 Cookie 中 `sessionid=undefined`，鉴权失败返回"登录已过期，请重新登录"。同时 `chat.ts` 也缺少下载 URL 图片时的浏览器 headers。
3. **Chat 404**：`data/models.json` 中没有 id 为 `"doubao"` 的模型条目，但测试脚本和前端默认使用 `model: "doubao"`，导致 `chat.ts` 路由的 `ModelManager.getModelConfig("doubao")` 返回 `undefined`，直接 404。

### 修复方案
1. `images.ts` 和 `chat.ts` 的 `uploadFile` 中，`axios.get` 下载远程图片时携带 `User-Agent`/`Accept`/`Referer` 浏览器 headers。
2. `chat.ts` 的 `uploadFile` 改为接受完整 `AccountContext` 对象（而非纯 token 字符串），确保 deviceId/webId 与主请求一致。
3. `data/models.json` 添加 `{ id: "doubao", type: "chat" }` 条目。
4. 增加图片后缀白名单和 Content-Type/URL参数 MIME 推断。

### 经验与教训
- **下载外部资源必须伪装浏览器**：对于 CDN 托管的资源（尤其是字节跳动），服务端下载时必须携带合法的 `User-Agent`，否则会被拦截 403。
- **上下文一致性原则**：涉及多步鉴权的 API（如先上传再发送消息），所有步骤必须使用相同的 `deviceId`/`webId` 等指纹信息，不能在中间步骤重新生成随机值。
- **配置完整性**：确保 `models.json` 包含所有会被 API 客户端使用的模型 ID。

1. **数据模型扩展**：在 `AccountManager.ts` 的 `Settings` 接口中新增 `videoTimeout` 字段，并设置默认值为 `180000`。
2. **控制器逻辑优化**：修改 `pollForVideoResult`，优先从全局设置中获取超时时间，并在 `createVideoCompletion` 中透传该配置。
3. **前端配置接入**：在 `admin.html` 的系统设置页面增加“视频生成超时 (ms)”输入框，实现参数的可视化配置与持久化。

### 经验与教训
- **参数解耦与可配置化**：对于耗时较长、环境依赖性强的业务逻辑（如视频/图片生成），其超时与等待频率不应硬编码，应通过配置系统下发，以便根据具体模型或硬件性能进行动态调整。
- **配置一致性**：新增配置项时，需确保全链路（从持久化 JSON 到 Manager 实例，再到 REST 路由，最后到前端 UI）的字段名称和单位保持严格一致，避免理解歧义。

---

## Bug #13: 图生图/图文对话仅支持单张图片

**日期**：2026-04-21

### 问题描述
1. 图生图只能传入单张参考图，无法同时上传多张图片进行融合/对比生成。
2. 图生图的 `ratio` 默认为 `1:1`，与上传图片的实际尺寸不匹配。

### 根本原因
1. `routes/images.ts` 校验器将 `image` 限定为 `string`，控制器 `createImageCompletion`/`createImageCompletionStream` 也仅处理单个字符串。
2. 路由层硬编码 `ratio: size || ratio || "1:1"`，未根据上传图片的实际尺寸推断比例。

### 修复方案
1. **路由校验**：`body.image` 同时接受 `string` 和 `string[]`。
2. **控制器多图**：将 `referenceImage` 统一为数组处理，使用 `Promise.all` 并行上传所有图片。
3. **比例自动推断**：新增 `detectRatio(width, height)` 函数，根据第一张图片尺寸匹配最接近的标准比例（1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3）。
4. **图文对话**：`chat.ts` 的 `extractRefFileUrls` 已原生支持从最后一条消息中提取多个 `image_url`，无需额外修改。

### 经验与教训
- **参数类型兼容性**：API 接口设计时，对于可能为单值或多值的参数（如文件上传），应从一开始就设计为 `T | T[]` 类型，避免后续破坏性变更。
- **默认值应智能化**：像 `ratio` 这类与输入内容紧密相关的参数，其默认值应优先从输入内容中推断（如图片尺寸），而不是硬编码一个固定值。

---

## Bug #14: 渠道备注 (Remark) 字段重启后丢失

**日期**：2026-04-21

### 问题描述
用户在管理后台为账号设置的“备注”信息，在项目重启或 Docker 容器重新运行后会消失，而其他信息（如限额、模型列表）均能正常保留。

### 根本原因
在 `src/lib/account-manager.ts` 的 `saveAccounts()` 方法中，定义持久化 JSON 结构的映射逻辑时，遗漏了 `remark: a.remark` 字段。导致每次保存 `accounts.json` 时，备注信息都没有被写入磁盘，重启后自然无法加载。

### 修复方案
在 `AccountManager.saveAccounts` 的字段映射列表中补充 `remark: a.remark`。

### 经验与教训
- **持久化同步检查**：在新增数据模型字段时，必须同步检查“读取（Load）”和“保存（Save）”两个环节。特别是在手动指定保存字段列表的情况下，极易遗漏新字段。
- **回归测试**：所有的配置项修改都应包含“重启测试”，以验证数据持久性是否符合预期。


---

## Bug #15: 连续使用时流式响应空返回且提前删除会话 (Premature Session Deletion)

**日期**：2026-04-22

### 问题描述
用户反馈在“连续使用”系统时，会出现 API 响应瞬间完成（如 11ms）但内容为空的情况。随后系统日志显示“删除会话失败：系统错误”。

### 根本原因
1. **状态码校验缺失**：在 `chat.ts` 和 `images.ts` 中，发起流式请求后未校验 HTTP 状态码。如果被豆包限速（429）或封禁（403），后端返回的可能是 JSON 错误信息而非流，或者是一个空流。系统误将其当作合法流开始处理。
2. **激进的清理逻辑**：系统的 `endCallback` 在流关闭时立即触发 `removeConversation`。如果流因为错误而瞬间关闭，且没有获取到有效的 `conversation_id`，清理函数会尝试删除一个空 ID，导致豆包返回“系统错误”。
3. **空返回导致的误判**：`receiveStream` 在流关闭时直接 `resolve`，没有检查是否真的收到了消息。

### 修复方案
1. **前置状态校验**：在处理流之前，检查 `response.status === 200`。非 200 状态直接抛出异常。
2. **删除保护**：在 `removeConversation` 中增加判断，如果 `convId` 为空或是 `"0"`，则取消请求。
3. **流异常检测**：如果流在极短时间内（如 100ms 内）且在没有任何有效事件（如 2001, 2003, 2005）的情况下关闭，应记录为错误而非成功。

### 经验与教训
- **不可信任的流成功**：流的“关闭”并不代表“成功”。必须通过业务上的标志位（如 `is_finish`）或收到的数据量来判定。
- **保护清理接口**：对于删除等写操作，必须确保操作对象（ID）有效，避免发送无效请求导致额外的后端压力和误导性报错。

---

## Bug #16: 远程重启接口缺失文档

**日期**：2026-04-24

### 问题描述
系统实现了 `/admin/restart` 接口用于远程重启服务，但 `API_DOCUMENTATION.md` 中未包含该接口的说明，导致用户不知道如何使用此功能。

### 根本原因
在新功能开发中，仅实现了后端逻辑和管理后台 UI，由于疏忽未同步更新 API 文档。

### 修复方案
在 `API_DOCUMENTATION.md` 的“工具与管理 (Utilities)”章节中增加了 `/admin/restart` 接口的详细说明，包括请求方法、鉴权要求和行为描述。

### 经验与教训
- **文档驱动开发 (DDD)**：在完成核心逻辑后，应立即更新对应的接口文档。
- **全链路检查**：新功能上线前，应核对代码、UI 和文档三者的一致性。

---

## Bug #17: 不打开浏览器时 Session 失效导致 -2001 错误 (Session Keep-Alive)

**日期**：2026-05-06

### 问题描述
当不打开豆包账号对应的浏览器（如比特浏览器）时，API 请求会持续报 `-2001` 错误（`RETRY_GENERATION_EMPTY: 会话 ID 为空`）。SSE 流在 0-1ms 内立刻结束，没有返回 conversation_id。重新打开浏览器后恢复正常，且 sessionid 本身并没有变化。

用户使用比特浏览器免费版（最多 10 个窗口），但账号数量超过 10 个，多出的账号因无法打开浏览器而无法使用。

### 根本原因
豆包服务端对 session 有**活跃度检测**机制。浏览器打开时会通过定时请求、WebSocket 心跳等方式保持 session 的"活跃"状态。当浏览器关闭后，session 因长时间无活动被标记为"不活跃"，导致 `/samantha/chat/completion` 等核心 API 拒绝请求，返回空的 SSE 流。

关键特征：
- sessionid 本身不会过期或变化
- 重新打开浏览器立即恢复（不需要重新登录）
- 说明不是 token 过期，而是服务端对 session 活跃度的判断

### 修复方案
在 `account-manager.ts` 中新增 **Session Keep-Alive（会话保活）** 机制：

1. **Settings 接口**新增 `enableKeepAlive`（默认 true）和 `keepAliveIntervalMinutes`（默认 5 分钟）
2. **定时任务**每隔指定间隔向 `https://www.doubao.com/im/conversation/info` 发送轻量级 GET 请求
3. **保活请求**携带完整的 `sessionid` 和浏览器 UA，模拟浏览器的活跃行为
4. **健康监控**保活失败时标记账号为 `unhealthy` 并记录日志

配置示例（`data/settings.json`）：
```json
{
  "enableKeepAlive": true,
  "keepAliveIntervalMinutes": 5
}
```

### 经验与教训
- **Session 活跃度 ≠ Token 有效性**：即使 token 未过期，服务端仍可能因 session 无活动而降级其权限。对于此类逆向工程项目，必须理解目标平台的 session 管理策略。
- **定时心跳是通用解决方案**：对于需要模拟浏览器行为的场景，定时发送轻量级 HTTP 请求是替代保持浏览器窗口的最简方案。
- **默认开启保护机制**：保活功能默认开启（`enableKeepAlive !== false`），避免用户忘记配置而导致问题复现。
---

## Bug #18: AI 生图结果带有水印 (Watermark Removal)

**日期**：2026-05-06

### 问题描述
豆包 AI 生成的图片默认带有官方水印（位于右下角）。用户希望通过 API 获取的是无水印的原图。网页版通过脚本 Hook `JSON.parse` 可以发现数据中其实存在无水印的版本，但 API 之前只提取了常规的 `image_ori.url`。

### 根本原因
豆包后端在返回图片生成结果（`creations` 数组）时，每个图片对象包含多个 URL 字段：
- `image_ori.url`: 标准原图（通常带水印）
- `image_preview.url`: 预览图（带水印，压缩）
- `image_thumb.url`: 缩略图（带水印，小图）
- `image_ori_raw.url`: **原始无水印图（真正的源文件）**

之前的代码逻辑在提取 URL 时按顺序尝试 `image_ori` -> `image_preview` -> `image_thumb`，忽略了 `image_ori_raw`。

### 修复方案
在 `images.ts` 控制器中修改图片提取逻辑：

1.  **优先提取逻辑**：在 `extractImageUrlsFromCreations` 和 `createTransStream` 中，将提取顺序改为：
    `image_ori_raw.url` (最高优先级) -> `image_ori.url` -> `image_preview.url` -> `image_thumb.url`
2.  **代码实现**：
    ```typescript
    const finalUrl = img?.image_ori_raw?.url || img?.image_ori?.url || img?.image_preview?.url || img?.image_thumb?.url;
    ```
3.  **结果**：API 返回给客户端的 Markdown 链接或 JSON URL 列表现在指向无水印的原始文件。

### 经验与教训
- **深入挖掘返回报文**：逆向协议时，返回 JSON 中的每个字段都值得仔细检查，往往隐藏着高级功能（如无水印图、高清链接等）。
- **字段命名规律**：通常带有 `raw`、`source`、`original` 字样的字段更有可能指向未经过滤或处理的原始资源。
- **前后端一致性**：通过分析浏览器插件/脚本的 Hook 逻辑，可以快速定位后端响应中的关键字段，提高开发效率。

# [NEW] Browser-Related Server Memory Leak (浏览器后台进程管理内存泄露)

## 1. 问题描述
当用户在管理后台点击“打开浏览器”后，服务器进程的内存占用会持续上涨，即使关闭浏览器后上涨也不会停止。涨的是 Node.js 服务器进程本身的内存，而不是浏览器进程。

## 2. 根本原因分析
1. **外部进程调用缺少超时控制**：`BrowserProfileManager` 中的 `getProcessesByUserDataDir`、`getProcessDetails` 和 `killProcessTree` 等方法调用 `powershell.exe` 和 `taskkill` 时没有设置 `timeout`。在某些 Windows 系统环境下，PowerShell 命令（尤其是 `Get-CimInstance`）可能会因为 WMI 故障或进程过多而挂起。
2. **Watcher 叠加泄露**：系统每 5 秒通过 `setInterval` 轮询一次浏览器状态。如果某次轮询中的 PowerShell 调用挂起，对应的 async 函数就会一直处于 `pending` 状态留在内存中。由于 `setInterval` 不等待上一次完成，每 5 秒都会产生一个新的挂起函数及其实际占用的子进程句柄和缓冲区，导致内存持续上涨。
3. **Promise 锁链条泄露**：`runWithProfileLock` 使用了 Promise 链来保证操作原子性。如果某个操作（如 `warmupBrowser` 中的 Puppeteer 调用）挂起且没有超时，该 Profile 的锁将永远无法释放。后续的定时热机（Cron）会不断向该 Promise 链添加新的 `.then()` 回调，导致内存随时间缓慢增长。

## 3. 修复方案
1. **全面增加超时保护**：为所有 `execFile` 调用增加 `timeout: 15000` (15秒) 的配置，确保外部命令不会永久阻塞 Node.js 事件循环。
2. **将 setInterval 改为递归 setTimeout**：将 Session Watcher 改为在当前任务完成后再调度下一次任务，避免在任务执行缓慢或挂起时产生并发堆积。
3. **增强 PowerShell 命令稳健性**：在 PowerShell 脚本中增加 `-ErrorAction SilentlyContinue` 并优化查询逻辑。
4. **优化锁机制**：虽然 Promise 链是标准的，但应确保链中的每个环节（action）都有自己的超时控制，防止死锁。

## 4. 经验与教训
- **所有的外部 I/O 必须有超时**：无论是网络请求还是本地子进程调用，只要涉及跨进程通信，就必须假设对方可能会死锁或挂起。
- **避免并发轮询堆积**：对于耗时可能波动的定时任务，优先选择“任务完成后再设下一次定时”的模式，而不是固定频率的 `setInterval`。
- **监控 pending 任务**：在复杂的异步系统中，如果内存持续增长，应优先排查是否存在大量未完成的 Promise 或被持有的闭包。

---

## Bug #18: 浏览器账号探活并发状态写入冲突与 JSON 解析失败

**日期**：2026-05-10

### 问题描述
在高频并发执行浏览器账号探活（Browser Probe）时，服务器磁盘写入出现 high-frequency 文件锁死错误（如 `EBUSY`），有时会导致 `accounts.json` 被写为空文件或者写入破损的 JSON 串，从而在下一次服务启动时导致 JSON 解析崩溃。

### 根本原因
1. **并发 I/O 脏写**：在探活过程中，系统在更新账号状态后会通过 `AccountManager.updateAccount` 调用 `saveAccounts` 将最新的 `Cookie` / `LocalStorage` 写入到磁盘中。在高并发探活时，多个异步进程在没有写入互斥机制的情况下同时写同一个 JSON 文件，导致文件写入锁冲突。
2. **磁盘状态脏覆盖**：部分执行中的异步探活由于写锁失败，导致将空白或不完整的数据覆盖写入到磁盘。
3. **缺少限流保护**：对 `probeBrowserAccountsIfDue` 没有设计严格的并发队列与过期时间检查，导致探活任务并发过多，超过 Windows 下的子进程承受上限。

### 修复方案
1. **引入排他串行写锁**：在 `AccountManager` 中引入排他写锁队列，利用 Promise 链式机制将所有的磁盘写文件（`saveAccounts`）操作进行强制串行化排列，彻底解决并发写冲突。
2. **探活状态防重防并发**：在进入 `probeBrowserAccountsIfDue` 时增加锁状态判断，若已有正在探活的相同账号，则直接跳过或等待，避免产生重叠调用。
3. **非阻塞安全写回**：对所有的 JSON 读写操作增加严格的 try-catch 保护，写入时先写入 `.tmp` 临时文件，确认写入成功后再通过原子替换重命名为 `accounts.json`，确保数据文件的绝对完整性。

### 经验与教训
- **高并发下的文件存储安全性**：单文件数据库在高并发操作下必须提供应用层串行队列（写入锁），否则随时面临文件脏写和损毁。
- **临时写入原子替换**：通过先写临时文件再重命名的方式是保证数据文件持久化安全的黄金标准。
- **防重机制前置**：异步高开销任务在触发前必须有就地的防重和限流锁，防止下游拥塞。

---

## Bug #19: npm run dev 模式下内存持续上涨与 CPU 占用过高 (Watcher Loop)

**日期**：2026-05-11

### 问题描述
在 `npm run dev` 开发模式下，一旦打开浏览器或触发浏览器探活，服务器 CPU 占用会上升至 7-10%，且 Node.js 进程内存持续上涨直到爆满。而在 `npm start` 生产模式下运行正常。

### 根本原因
1. **监听死循环 (Watcher Loop)**：`tsup --watch` 默认监听了 `data`、`logs` 等频繁变动的目录。
2. **触发链条**：
   - 浏览器打开或探活 -> 后端写日志到 `logs/` 并同步状态到 `data/accounts.json`。
   - `tsup` 监测到文件变动 -> 重新编译 -> 通过 `onSuccess` 重启服务。
   - 新服务启动 -> 初始化健康检查/探活 -> 再次写日志/数据 -> 再次触发编译重启。
3. **资源积压**：`--dts` 生成类型定义文件极其消耗内存，加上频繁的重启导致内存和 CPU 迅速耗尽。

### 修复方案
修改 `package.json` 中的 `dev` 脚本：
1. 使用 `--ignore-watch` 参数显式忽略 `data`、`logs`、`.cache` 和 `dist` 目录，切断监听死循环。
2. 在 `dev` 脚本中移除 `--dts` 参数，仅在 `build` 脚本中保留，减少开发时的内存开销。

### 经验与教训
- **Watch 范围控制**：在使用带 `onSuccess` 重启机制的监听器（如 `tsup`、`nodemon`）时，必须严格限制监听范围，排除所有程序运行产生的日志和持久化数据目录。
- **开发与生产差异**：当 `dev` 模式出现性能问题而 `start` 模式正常时，应优先排查监听器配置和构建工具的副作用。

---

## Bug #20: 浏览器账号创建后 UI 不自动刷新 (JS Crash)

**日期**：2026-05-11

### 问题描述
在管理后台 浏览器账号页面，点击新增浏览器账号并保存成功后，弹窗不会自动关闭，列表也不会自动刷新，必须手动刷新页面才能看到新账号。

### 根本原因
1. **作用域变量引用错误**：在 submitBrowserAccount 回调函数中，错误地引用了未定义的变量 cc。
2. **执行链中断**：JavaScript 在执行到 cc.webId = ... 时抛出 ReferenceError: acc is not defined 异常，导致后续的 closeBrowserModal() 和 etchData()（刷新逻辑）被跳过。

### 修复方案
1. **移除冗余错误代码**：在 public/admin.html 中移除 submitBrowserAccount 函数内对 cc 的赋值操作。
2. **保持自动刷新逻辑**：确保 etchData() 在请求成功后被正确调用，以从后端获取最新的账号列表。

### 经验与教训
- **代码审查与测试**：在进行代码重构或复制类似逻辑时，必须确保所有引用的变量在当前作用域内均有效。
- **异常处理的局限性**：虽然 	ry-catch 捕获了异常并弹出了 Toast，但逻辑中断导致了用户体验上的功能失效。应确保关键流程（如 UI 状态重置）的鲁棒性。

## Bug #21: 异步媒体生成任务无法获取有效的任务 ID

**日期**：2026-05-11

### 问题描述
在异步任务（图片/视频/音乐）的创建接口中，系统偶尔无法获取到正确的任务 ID，导致后台执行逻辑失败。客户端在拿到无效 ID 后开始轮询，最终由于找不到任务记录而显示 'failed'。此外，系统在初始化某些异步渠道时如果没能正确校验 ID，会导致使用空白的提示词或无效的参数进行调用。

### 根本原因
任务生成和账户获取逻辑中存在异步竞态条件。在并发创建任务阶段，异步的执行器（executor）未能同步拿到成功创建的任务 ID 便提前返回或进入下一步处理。

### 修复方案
1. **前置路由拦截**：在 `src/api/routes/media.ts` 中，在调用 `createTask` 之前，先完成账户状态和支持模型的同步校验与预分配。
2. **及时报错阻断**：若账户分配或 ID 生成失败，直接返回 403 错误，防止创建无效的异步任务 ID。
3. **优化报错提示**：在 `sync-task-query` 的轮询逻辑中优化提示语，指导用户查看前置任务的创建是否成功。

### 经验与教训
- **异步时序控制**：在复杂的异步交互流中，任务 ID 等核心凭证必须确保在创建操作完全落库并返回后，再向下游触发轮询或后续流程。
- **接口快速失败**：在输入参数或环境依赖项不满足条件时（如账户不可用），应在入口处立即阻断请求，防止产生无效的脏数据。

## Bug #22: test_music_async.py 轮询报错 AttributeError

**日期**：2026-05-11

### 问题描述
在异步音乐任务轮询过程中，脚本抛出 AttributeError: 'NoneType' object has no attribute 'get'，导致程序中断。

### 根本原因
1. **响应异常处理不足**：当 API 返回的 data 字段为 null 时，脚本未进行非空检查就直接调用 .get() 方法。
2. **模型名称配置错误**：查询负载中的 model 字段被错误地设置为了 'async'，而 API 文档要求必须是 'async-task-query'。

### 修复方案
1. **修正模型名称**：确保查询负载中使用正确的 async-task-query。
2. **增加非空检查**：在处理 API 响应时，增加了对 task_data 的 None 检查。
3. **完善日志记录**：当返回异常数据时，打印原始响应内容以便排查。

### 经验与教训
- **始终校验 API 返回值**：不能假设 API 总是返回预期的 JSON 结构，特别是 data 字段。
- **严格遵守文档规范**：模型名称等关键参数必须与 API 文档保持完全一致。
- **增强脚本健壮性**：在循环轮询逻辑中增加 try-except 和非空保护，避免单次异常导致整个任务失败。

## Bug #23: 浏览器账号探活并发状态混淆与系统账号数量合并统计缺陷

**日期**：2026-05-17

### 问题描述
1. **浏览器账号并发探活状态混淆**：在浏览器账号管理页面，快速并发点击多个账号的“立即探活”时，由于前端缺乏行级状态隔离机制且共用全局的 loading，第一个完成的探活请求触发 fetchData() 会直接覆盖其他还在进行中的账号的 UI 状态，导致它们退回到旧成功状态，引起探活状态未被物理隔离的错觉。
2. **系统账号数量合并统计**：控制台系统启动日志及仪表盘、侧边栏直接展示 totalAccounts，将 API 渠道数与浏览器账号数混为一谈，造成两类完全不同用途账号数量的概念合并与统计混淆。

### 根本原因
1. **行级隔离机制缺失**：前端探活状态依赖全局 loading 刷新，没有在前端实现局部的、排他的行级状态跟踪（如 probingAccountIds）并禁用相关行其他并发按钮操作。
2. **账号指标计数重叠**：getStats() 方法中未将 isBrowserManagedAccount 账号区分开，且 UI 没有在主仪表卡片和侧边栏设计专门的分离统计区块。

### 修复方案
1. **后端数据库串行写锁**：在 `AccountManager` 类中声明 `private saveQueue = Promise.resolve();`。通过 Promise 链式队列将所有高频并发的 `saveAccounts` 磁盘异步写入操作串行排队，彻底杜绝 Windows 平台上的 `EBUSY` 文件写入锁冲突或数据文件脏写覆盖。
2. **路由脱敏数据单行对齐**：在 `/admin/browser-accounts/:id/probe` 和 `sync-state` 接口中，数据更新完毕后，利用 `AccountManager.getBrowserAccountsData()` 重新获取并返回单个经过完整映射、掩码脱敏过的账号对象。
3. **前端就地局部精准更新**：在 `probeBrowserAccount` 和 `syncBrowserState` 成功回调中，**完全删除全局 `fetchData()` 调用**，直接利用接口返回的单行数据在 Vue 的 `browserAccounts.value` 数组中就地通过 `id` 查找并进行单项替换。这保证了其他正在探活中账号的 DOM 节点与 Reactivity 状态保持绝对纯净和物理隔离。
4. **探活中文字状态保护**：重构表格行底部的 `responseSummary` 区域。当账号处于 `isProbing(acc)` 时，该文字区被保护并高亮显示为：`“正在执行 chat 探活，请稍候...”`（附加呼吸动画），完全屏蔽历史探活摘要，消除任何混淆错觉。
5. **Dashboard 5列高级卡片拆分**：将主控面板从 `lg:grid-cols-4` 升级为 `lg:grid-cols-5`，把第一个合并的卡片彻底拆分为两张极其高端的独立卡片（“API 渠道总数”与“浏览器档案总数”），分别拥有独立的 Lucide 图标与已启用数量比率角标。

### 经验与教训
- **长耗时异步行为的 UI 隔离设计**：绝不能依赖单一的全局刷新机制（如 `fetchData()`）来更新并发的长耗时异步列表行，因为旧数据的重绘会覆盖其他处于等待态行的临时 UI 表现。必须使用局部精准就地更新，以确保完美的并发控制与极致平滑的交互。
- **高并发写操作的文件锁机制**：在无多版本并发控制（MVCC）的简单 JSON 文件数据库系统中，任何高频并发写入动作必须在应用层（如使用 Promise Chain）进行严格串行化，否则多物理进程并发异步写 I/O 极易产生死锁或数据丢失。
- **UI 设计的黄金法则**：当功能实体的逻辑概念完全正交时（如提供 API 反代服务的渠道 vs. 网页托管 Puppeteer 档案），其关键指标绝不能合并统计。应使用设计高档的、正交的网格布局进行拆分展示，既清晰又极具专业感。

---

## Bug #24: 豆包视频生成新多模态 content_block 适配与顶层 chat_ability 场景分流升级

**日期**：2026-05-20

### 问题描述
豆包官方后端对接口端点和请求体进行了多模态统一升级，彻底淘汰了旧版的 `/samantha/chat/completion` 发送序列化 JSON 字符串的过时方式。当使用旧版接口发送请求时，由于后端架构变更，导致生成任务面临失败，无法正常发起视频生成或者无法获取正确的异步视频任务信息。

### 根本原因
1. **多模态架构演进**：豆包不再接受通过普通文本 `content` 加载大段序列化 JSON 的方式进行多模态视频生产，而是统一使用全新的内容块数组 `content_block`（文本剧本块为 `10000`，图片参考图附件块为 `10052`）。
2. **场景路由机制**：在统一 `/chat/completion` 后，网关不再按 URL 路径做服务分发，而是读取请求体最外层独立的 `chat_ability` 参数，利用 `ability_type: 17` 进行视频生成的精准分流。
3. **动态分辨率适配**：旧的参考图大小被硬编码，导致不同长宽比的参考图出现扭曲或不兼容。

### 修复方案
1. **重构视频请求 payload**：
   - 彻底废弃旧的 `content_type: 2020`，重新设计并根据参考图的有无动态构造多模态内容块 `content_block`。
   - 自动在文本剧本中前置拼接豆包专属的场景描述：`帮我生成视频：比例 「${ratio}」${prompt}`，完美贴合网页端生成逻辑。
2. **接入真实图片分辨率**：
   - 在 `images.uploadFile` 时提取返回的图片真实宽高，通过 mappedAttachments 的 `width` 和 `height` 将其动态载入附件包中，彻底消灭硬编码。
3. **升级场景控制参数**：
   - 将原接口统一变更为最新的 `/chat/completion` 路由，并在最外层挂载规范的 `chat_ability` 字段，封装比例控制。
   - 精细对齐 `option` 和 `ext` 中的各项高精度指纹和配置参数。

### 经验与教训
- **多模态协议统一**：随着大模型应用由纯文本走向多模态，请求协议也逐步标准化（例如 content_blocks 块化设计）。在反代适配中，必须灵活分析官方最新的 Payload 特征，及时对齐多模态规范。
- **高动态参数保持**：针对多媒体任务（图片或视频生成），尺寸参数非常关键。在提取用户上传的多媒体附件时，应自动解析物理文件的真实分辨率与最接近的长宽比，而不是使用默认写死的值，这对于生成质量的稳定性至关重要。

---

## Bug #25: 豆包异步任务『后扣费』额度结算保护机制与测试轮询状态终止判断对齐

**日期**：2026-05-20

### 问题描述
1. **失败白扣额度问题**：异步视频（以及音乐）任务生成周期长、易失败。在旧设计中，由于在请求下发之初即执行了“预扣费”，一旦生成任务在后台轮询期间由于风控、超时等原因宣告失败，用户账号的使用次数依然会被扣减。此外，若任务成功，在回调时可能触发二次累加，导致“多扣额度”。
2. **测试脚本轮询不退出**：在执行 `test_new_video.py` 时，视频明明已经成功生成并且控制台已打印 `succeeded` 状态，但测试脚本由于只识别旧版本的 `completed` 成功标识，从而无限在控制台卡死进行多余轮询。

### 根本原因
1. **扣费时机与机制错配**：对于高失败率、高延时的异步任务，依然套用了同步对话（chat）的“锁账号即扣费”的前置预扣费逻辑，缺乏失败退款或任务确认交付后的“后扣费”闭环。
2. **状态机判定范围窄**：豆包视频生成系统的最终成功状态码在当前版本中被标记为了 `succeeded`，而测试脚本中的状态判定硬编码为了 `completed`，导致成功信号被错误过滤，无法打破轮询。

### 修复方案
1. **取消前置预扣费**：
   - 重构 `AccountManager.lockAccount`，在请求被调度分发并加锁账号时，对 `video` 与 `music` 类型**彻底移除预先自增 `usage` 额度的行为**，保护资产安全。
2. **实现精确的后置交付扣费（后扣费）**：
   - 精塑 `video.ts` 中的 `createVideoCompletion` 控制器流：只有在任务从轮询中正常苏醒，**且 `videos.length > 0` 真正带回了合法的视频下载 URL 时**，才通过调用 `AccountManager.updateAccountUsage(accountId, 'video')` 累加账号被消费的使用次数。对于生成超时或返回为空的情况，概不计入使用额度。
3. **兼容多状态机判断**：
   - 升级 `test_new_video.py` 脚本，将状态终止检测判定扩展为 `status in ("succeeded", "completed")`。只要监测到任务顺利走完并成功产出，立刻提取 URL 详情并利落地打破循环退出。

### 经验与教训
- **异步耗时服务必须采用后扣费**：对于任何包含异步队列、由回调或轮询交付的第三方云服务（如视频生成、音频合成），绝不能在提交请求时做“一锤子买卖”式的预扣费。应该在结果安全落地、数据真实返回后才触发收费逻辑，以确保消费额度的绝对公平与健康性。
- **宽容的状态断言设计**：在编写反代测试与监控脚本时，针对状态码（如 `succeeded` / `completed` / `finished`）应该保持一定的兼容与弹性，以避免因为上游微小的文案变更导致测试进程卡死在无效循环之中。

---

## Bug #26: 视频生成卡人脸/安全审核时无限轮询直至超时的问题

**日期**：2026-06-03

### 问题描述
在图生视频中，如果用户上传的提示词或参考图包含敏感信息或真人肖像（触发卡人脸/风控审查失败），系统不会提前终止任务，而是持续向 `/im/chain/single` 发送拉取请求，一直轮询直到 180 秒（3 分钟）超时结束才返回空数据，浪费了系统资源和响应效率。

### 根本原因
1. 在 [video.ts](file:///d:/daima/doubao-free-api-master/src/api/controllers/video.ts) 的 [pollForVideoResult](file:///d:/daima/doubao-free-api-master/src/api/controllers/video.ts#L234) 轮询逻辑中，仅以 `videos.length > 0`（成功拿到视频）或时间超时作为退出循环的条件。即使豆包在消息链中返回了侵权、违规或肖像保护等警告文案，轮询机制也由于缺乏相关的关键字断言，无法识别失败状态并提前阻断。
2. 即使我们在轮询遍历中抛出了 `APIException`，但由于该异常被 `while` 循环体内最外层的 `try ... catch (err)` 块捕获且未重新抛出（Re-throw），导致异常被内部静默吞掉，程序继续进行下一轮的 5 秒等待和重复请求，未能真正提早结束轮询。同时，因为没有抛出错误，外层调用以 200 状态响应成功（但在回复中显示超时），导致上游计费系统（如 One API）误以为生成成功而扣除了用户的次数额度。

### 修复方案
在 [pollForVideoResult](file:///d:/daima/doubao-free-api-master/src/api/controllers/video.ts#L234) 的消息遍历循环开始前，增加针对消息内容的快速安全审核与肖像保护关键字匹配。
1. 将 `msg.content` 统一序列化为字符串进行内容审查：
   - 情况1 (疑似侵权/违规/版权限制)：当包含 `"疑似包含侵权"`、`"侵权 / 违规"`、`"换个主题再试试"` 或 `"版权"` 时，立即记录日志并抛出 `APIException` 异常终止轮询，提示内容安全或版权审核失败。
   - 情况2 (肖像保护)：当包含 `"出于肖像保护考虑"`、`"不支持上传真实人脸"` 或 `"真实人脸素材"` 时，立即记录日志并抛出 `APIException` 异常终止轮询，提示出于肖像保护暂不支持真实人脸。
2. 在循环体底部的 `catch (err)` 中，增加类型判断 `if (err instanceof APIException) throw err;`。确保触发风控与安全异常时，错误能正常穿透并阻断 `while` 循环。
3. 异常被外层捕获后，同步接口将及时向客户端返回 500 状态的安全阻断错误（防止上游扣减计费）；异步任务管理器能接收到抛出的错误并将任务物理标记为 `failed` 状态，免去了冗余的等待时间。
4. 在 [src/api/routes/video.ts](file:///d:/daima/doubao-free-api-master/src/api/routes/video.ts) 的视频路由 `catch(err)` 分支中，增加对安全和版权错误的拦截旁路：如果错误信息包含安全或版权相关的关键字，直接抛出错误且不触发 `applyResponsePolicy`，防止因 `-2001` 被当作未定义网络瞬时错误而重新选号并无限重试 3 次，达到了“一经审核失败，立刻彻底终止”的完美闭环。

### 经验与教训
- **异常链路的提前退出（Early Exit）**：在长耗时的异步/轮询场景中，除了关注成功状态的捕获外，也必须重点分析并匹配上游可能返回的全部异常状态（如违规、限流、保护策略等）。一旦发现由于不可逆原因导致的任务失败信号，应立刻提前打破轮询以释放进程与网络资源。
- **匹配宽容性与精确性的平衡**：使用具有强特征的多词汇短语或词组组合来进行安全词审查，比单一的 "人脸" 等分词更具鲁棒性，能够有效消除常规输入中产生误判的负面影响。

---

## Bug #27: 今天的生成次数已经达到上限兼容与直连Token状态同步问题

**日期**：2026-06-03

### 问题描述
1. **生成额度上限不自动重试**：当 Doubao 账号的使用频次触及平台限制时，其响应中会输出 `"今天的生成次数已经达到上限"`。系统此前未对此特定频次/限流文本进行早期兼容性检测，导致请求被当作常规错误而不会触发跨账号自动轮询重试。
2. **直连 Token 状态始终为空闲（Idle）**：当用户在管理后台点击或直接在调用中使用具体渠道的 API Key（`isPooled = false` 非池化模式）时，后台虽然能够成功请求，但其账号状态在“渠道管理”列表中自始至终被显示为 `idle` 状态，不会变更成 `busy` 或 `cooldown`，造成统计和可视化交互方面的状态不同步。

### 根本原因
1. **缺失针对限额的特殊错误拦截**：不管是流式响应解析（`receiveStream`、`createTransStream`）还是视频轮询（`pollForVideoResult`），均未对 `"今天的生成次数已经达到上限"` 等关键字做拦截抛出，且在路由的错误重试判定（`RETRY_GENERATION_EMPTY` 之外）中，也没有捕获到此类限额错误来触发用量上限更新与跨账号重试。
2. **直连模式缺失 Lock / Release 周期**：在 `/completions` 和各个 `/generations` 路由中，系统仅对池化模式（`isPooled = true`）执行了 `AccountManager.acquireToken` 和 `AccountManager.releaseToken`。对于传入特定 Bearer Token 的非池化模式，则直接用 token 字符串进行请求，完全绕过了 `AccountManager` 内的状态锁定与冷却管理。

### 修复方案
1. **限额拦截与用量封顶机制**：
   - 在 `chat.ts`、`images.ts`、`video.ts` 控制器中的 `receiveStream`/`createTransStream`/`pollForVideoResult` 校验位置，增加 `"今天的生成次数已经达到上限"` 与 `"生成次数已经达到上限"` 的匹配。当检出后抛出 `APIException` 带有专属前缀 `"RETRY_GENERATION_LIMIT"` 的错误信息。
   - 在所有的接口路由（`chat`、`images`、`video`、`music`、`media`） catch 块中拦截此错误。检测到后将 `policyAction` 设置为 `retry` 触发账号轮询重试，同时将当前被封顶账号的对应额度变量（如 `usageVideo`）直接设为最大值（如 `limitVideo > 0 ? limitVideo : 99999`），并调用 `AccountManager.saveAccounts()` 保存状态，从而从账号池中临时剔除该满额账号。
2. **直连 Token 状态监控闭环**：
   - 升级 `AccountManager`，新增 `getAccountByToken(token: string)` 用于匹配持久化中的具体账号对象，并将 `lockAccount` 及 `saveAccounts` 调整为 `public` 属性。
   - 在各个接口路由中，若 `isPooled` 为 false，先使用 `getAccountByToken` 尝试获取具体的配置账号。若获取成功，在业务执行前显式调用 `lockAccount` 将其状态变更为 `busy`，并在 `finally` 或流的关闭/异常事件回调中调用 `releaseToken` 触发状态冷却，从而无缝接入后台的状态机渲染周期。

### 经验与教训
- **池化和直连模式在状态跟踪上应当保持一致**：即使是用户直连使用特定 Key，在系统内部依然应该被映射为对应的实体并接入生命周期管理，以确保持久化显示与实体的实际运行状态完全统一。
- **特定业务错误的针对性升级**：类似于“次数达到上限”、“登录状态过期”等跟额度或权限高度相关的特殊业务错误，不能简单地当作普通异常抛给用户。应当将其捕获，并作为运行时状态机调整的反馈（例如更新用量并触发换号重试），以极大地增强反代集群的自愈能力与服务可用性。

---

## Bug #28: 客户端提前关闭流式连接导致账号永久锁定繁忙状态 (Stream Abort Account Leak)

**日期**：2026-06-03

### 问题描述
在使用图像（images）、视频（video）、音乐（music）生成接口流式响应时，若客户端在流式传输未结束前提前主动中断/关闭连接（如在网页上点击取消生成或直接断开连接），对应的账号状态在“渠道管理”列表中会永久显示为 `busy` 繁忙，无法回到 `idle`，导致可用渠道不断消耗耗尽。

### 根本原因
1. 流式响应在客户端提前中断时，Koa/Node.js 底层只会触发流的 `'close'` 事件，而不会触发 `'end'`（正常结束）或 `'error'`（发生错误）。
2. 旧的路由逻辑（`images.ts`, `video.ts`, `music.ts`）中，仅对流 `s` 绑定了 `s.on('end', ...)` 和 `s.on('error', ...)`，没有绑定 `s.on('close', ...)`，这导致在此情况下 `releaseToken` 逻辑被跳过。
3. 之前已经修复了 `chat.ts` 的流式退出事件，但未在图像、视频和音乐路由中统一同步。

### 修复方案
在 `images.ts`、`video.ts`、`music.ts` 路由的 stream 响应分支中，引入一个防重复释放的 `release` 助手函数，并同时监听三个事件：
```typescript
const token = isPooled ? account.token : matchedAccount?.token;
if (token) {
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        AccountManager.releaseToken(token);
    };
    s.on('end', release);
    s.on('error', release);
    s.on('close', release);
}
```

### 经验与教训
- **流生命周期事件的完整覆盖**：在 Node.js 中，任何与资源锁定绑定的可读流生命周期处理，都必须同时绑定 `'end'`（数据读完）、`'error'`（出错异常）与 `'close'`（底层套接字/流销毁），确保无论是顺利交付还是异常中断，均能触发回收机制。
- **单次释放保护设计**：使用带有 Boolean 标志（如 `released`）的独立闭包回调来包装释放逻辑，防止同一流触发多个事件导致重复释放及控制台 warning 报错。

---

## Bug #29: 服务重启接口 exit(0) 导致 watchdog 守护进程无法自动重启 (Service Restart Watchdog Exit Code)

**日期**：2026-06-03

### 问题描述
管理员在后台控制面板点击“重启服务”按钮后，后台服务进程终止，但没有自动拉起，反而把终端控制台完全关闭，导致必须手动在终端重新运行 `npm run dev` 或 `npm start` 才能恢复服务。

### 根本原因
1. 项目使用了 `src/daemon.ts` 作为看门狗进程启动守护服务，守护进程在 `childProcess.on("close")` 监听子进程的退出状态码。
2. 守护进程中硬编码了当子进程退出码 `code === 3` 时执行 `createProcess()` 自动拉起重启；而 `code === 0`（正常退出）时，守护进程只记录 `process has exited` 并不执行重启，最终整个守护进程与控制台直接退出。
3. `/admin/restart` 接口原逻辑延时调用 `process.exit(0)`，传递了 0（代表正常退出）而不是 3，使看门狗退出了守护，进而导致无法重启。

### 修复方案
修改 `src/api/routes/admin.ts` 中的 `/admin/restart` 接口处理函数，将 `process.exit(0)` 修改为 `process.exit(3)`，并在旁边注明原因，以触发 `daemon.ts` 的自动拉起流程。

### 经验与教训
- **对齐退出信号语义**：自定义的控制流或进程守护机制下，应特别注意各个退出状态码（Exit Code）的精确含义并严格保持前后端对齐。不能将“管理重启”误归于“常规正常退出 (Code 0)”。

---

## Bug #30: Windows 启动脚本 start-windows-5566.bat 拦截非零退出码导致重启功能在终端失败

**日期**：2026-06-03

### 问题描述
将服务端重启退出的 Exit Code 调整为 `3` 后，在 Windows 环境下双击或在终端通过 `start-windows-5566.bat` 运行服务时，点击重启服务按钮依然无法成功重启，且控制台打印 `[dbapi] Startup failed.` 后进程直接退出/挂起。

### 根本原因
1. `start-windows-5566.bat` 脚本直接通过 `call npm run start` 启动生产服务。
2. 脚本中使用了 `if errorlevel 1 goto :fail` 来捕获启动或运行时的异常。在 Windows 批处理中，`if errorlevel N` 表示当退出码大等于 N 时条件成立。
3. 当服务端调用 `process.exit(3)` 触发重启时，返回的退出码是 `3`。由于 `3 >= 1`，批处理认为启动/运行失败，进而跳转到了 `:fail` 代码块，打印了 `Startup failed.` 并结束了脚本。

### 修复方案
修改 `start-windows-5566.bat`，在检测 `errorlevel 1` 之前，先精确匹配退出码是否等于 `3`。如果是，则提示重启并跳转回 `:start_server` 重新拉起服务：
```bat
:start_server
echo [dbapi] Starting production server...
call npm run start -- --port=%SERVER_PORT%
if %errorlevel% equ 3 (
  echo.
  echo [dbapi] Server requested restart. Restarting...
  echo.
  goto :start_server
)
if errorlevel 1 goto :fail
```

### 经验与教训
- **批处理中 errorlevel 的比较机制**：Windows 批处理的 `if errorlevel N` 是大等于（>=）比较，如果需要精确匹配，建议使用 `%errorlevel% equ N` 语法，或按数值从大到小的顺序进行 `errorlevel` 条件检查。
- **运行环境的全链路测试**：在涉及底层进程退出的修改时，不能只核对守护进程（如 `daemon.ts`），还要把所有的入口引导脚本（如 `.bat`、`.sh`）一同纳入回归测试，确保在直连启动与守护启动的各种环境下表现一致。

---

## Bug #31: 即梦模型配置页面 HTML 重复渲染导致数据与操作冲突

**日期**：2026-06-04

### 问题描述
管理员在后台控制面板访问“即梦模型”页面时，发现该页面下的即梦模型列表以及添加即梦模型按钮等 HTML 结构发生了完全重复的渲染。由于存在两个功能完全相同但 ID 相同的 DOM 段，在双向绑定和事件监听时，导致多次拉取、DOM 数据不一致或者在修改配置保存时引发意料之外的数据脏写和交互冲突。

### 根本原因
在开发 `admin.html` 页面时，在 `Main Content` 部分错误地连续嵌入了两个 `v-if="activePage === 'jimeng-models'"` 块（分别在 798 行与 875 行），代码段之间是完全的物理复制，没有做到逻辑与结构上的去重。

### 修复方案
在后台进行模块化重构时，将所有的 7 大模块拆分为各自独立的 HTML 文件：
1. 彻底去除了原本合并在 `admin.html` 中繁琐的 accounts、browser-accounts、models、jimeng-models、usage、settings 页面，分别抽取成 `public/accounts.html`, `public/browser-accounts.html`, `public/models.html`, `public/jimeng-models.html`, `public/usage.html`, `public/settings.html`。
2. 在新抽离出的 `public/jimeng-models.html` 页面中，彻底清除并剔除了重复的那个 `activePage === 'jimeng-models'` 的 HTML 块，仅保留一份纯净、唯一的 DOM 段。
3. 统一了各页面侧栏跳转链接的指向，支持了 MPA (多页面应用) 跳转与各自的 Vue App 隔离加载。

### 经验与教训
- **模板代码审查**：在编写长文件或单页面巨石应用时，要注意代码复制带来的模板冗余，尤其是带有 `v-if` 或 `v-show` 的条件块。
- **模块化设计的优越性**：尽早把臃肿、大体量的多模块单页面文件重构成松耦合、小体积的独立模块或多页面，可以从根本上解决模板重复渲染等维护黑洞。

---

## Bug #32: MPA 页面切换延迟与频繁加载外部 CDN 导致的白屏闪烁

**日期**：2026-06-04

### 问题描述
将原本臃肿的 `admin.html` 拆分为 MPA（多页面应用）后，管理员在后台点击侧边栏切换“渠道管理”、“浏览器账号”、“即梦模型”等页面时，会出现非常明显的白屏闪烁和加载延迟（约 500ms~2s）。这严重影响了后台系统的操作流畅度。

### 根本原因
在 MPA 模式下，每次页面跳转（如 `accounts.html`、`browser-accounts.html`）都会导致浏览器重新向网络或缓存拉取巨型的外部 CDN 依赖（Tailwind CSS, Vue 3, Lucide 图标等），并重新编译 Tailwind 主题和解析 Vue 实例，这造成了极高的页面载入和脚本初始化延迟。

### 修复方案
将系统重构为 **静态模板预载单页面应用 (Pre-loaded Templates SPA)**：
1. **静态 HTML 模块化**：将各功能模块的纯 DOM 结构放置在 `public/templates/` 目录下的独立 HTML 片段中（如 `accounts.html`）。
2. **逻辑高度抽离**：将各页面的 Vue setup 逻辑合入 `public/js/admin.js` 中进行统一管理，解耦 DOM 与逻辑。
3. **外壳预载与 0ms 路由**：`admin.html` 作为 SPA 唯一的入口外壳，挂载所有模板的占位符。在 Vue 挂载前通过并行 `fetch` 预先将模板片段塞入 DOM 树，由 Vue 3 统一编译。页面切换通过 `window.location.hash` 配合 Vue 的 `activePage` 变量进行 `v-if` 条件渲染。
4. 切换无任何网络请求，响应时间降低为 **0 毫秒**，彻底消除了白屏闪烁。

### 经验与教训
- **依赖与网络开销权衡**：重度依赖 CDN 资源（如 Tailwind, Vue 运行时编译）的应用，应避免频繁跨页面加载（MPA），而应优先选择 SPA 架构。
- **模板与逻辑的合理拆分**：在 SPA 开发中，我们可以使用原生 `fetch` 并行预载 HTML 片段并动态更新占位符，从而在保持开发期“多文件模块化、高可维护”的同时，享受到 SPA 运行期的“零延迟、无白屏”体验。

---

## Bug #33: 物理删除旧版 MPA HTML 页面后导致用户历史浏览器标签及书签访问 404

**日期**：2026-06-04

### 问题描述
完成 SPA 架构重构并物理删除了根目录下原有的 `/public/models.html`、`/public/accounts.html` 等文件后，若用户浏览器此前保留了这些页面的历史标签页，或者用户点击了收藏的书签直接访问（例如：`http://127.0.0.1:5566/models.html`），浏览器会收到 404 Not Found 响应，无法正常打开系统。

### 根本原因
由于之前的 MPA 路由是物理路径路由，重构为 SPA 后，原有的 HTML 物理文件不复存在，Koa 服务器的静态资源拦截器找不到 `/models.html` 等文件，直接落入 404 未定义路由的处理逻辑。

### 修复方案
在 Koa 静态资源与错误路由拦截层（`src/lib/server.ts`）中，对历史遗留的 HTML 路径进行安全重定向拦截：
1. 拦截对 `/accounts.html`、`/browser-accounts.html`、`/models.html`、`/jimeng-models.html`、`/usage.html`、`/settings.html` 的 GET 请求。
2. 识别出目标页面标识（如 `models`）。
3. 状态码设为 `302`，调用 `ctx.redirect('/admin.html#<pageId>')` 重定向到 SPA 主入口的外壳相应 hash 路由上。
4. 保证了用户历史链接的向后兼容，实现无缝平滑过渡。

### 经验与教训
- **过渡期向后兼容性原则**：在进行从 MPA 到 SPA 或者是 API 路由大重构物理删除文件时，必须设计针对旧路径的重定向或优雅降级（Graceful Degradation）策略，避免直接向用户展示 404 或故障页面。

---

## Bug #34: 管理后台重构 HTML 模板导致重启服务进程按钮丢失

**日期**：2026-06-04

### 问题描述
在进行 SPA 架构重构时，由于原先的按钮在重构中遗漏，导致管理面板全局的“重启服务”按钮丢失，使得管理员无法远程重启后台 Node.js 服务。

### 根本原因
重构时删除了页面中调用 `restartService` 的 DOM 结构，且原先的 Danger Zone 卡片较深。用户更倾向于将其作为一个高频、显眼的系统级按钮放置于页面顶部状态栏。

### 修复方案
1. 废弃了设置页面底部的重启卡片。
2. 在 [admin.html](file:///d:/daima/doubao-free-api-master/public/admin.html) 顶部的全局 `<header>` 区域，在版本号卡片旁边添加了一个 4 字的 `重启服务` 按钮，绑定 `@click="restartService"`。采用 `glass-card` 及 `text-danger` 统一样式，确保美观与易用性。

### 经验与教训
- **按钮布局合理性**：系统基础级的快捷操作（如重启、刷新等）比起藏在多级子页面深处的卡片中，放在全局可见的顶部头部状态栏更加实用且醒目。
- **模板迁移与重构校验**：在拆分重构庞大的单页应用时，要保证全局共用操作的入口不要丢失。

---

## Bug #35: 即梦本地上传图片和视频时由于使用了未定义的 calculateCRC32 函数导致上传失败

**日期**：2026-06-04

### 问题描述
在进行即梦视频生成/图生视频测试时，如果通过本地图片上传（multipart/form-data），服务端会在获取上传令牌后报 `首帧图片上传失败: util_default.calculateCRC32 is not a function` 错误，导致上传和视频生成过程中断。

### 根本原因
1. `src/jimeng/lib/image-uploader.ts`（第 58 行）以及 `src/jimeng/lib/video-uploader.ts`（第 146 行）调用了未定义的 `util.calculateCRC32` 方法（该方法在主项目的 `src/lib/util.ts` 中缺失）。
2. 如果简单地替换为已有的 `util.crc32` 方法，由于该方法返回的是十进制有符号整数（如 `289740408`），而字节跳动 TOS 与 VOD 的上传 HTTP Headers 中 `Content-CRC32` 要求必须传入 8 位的十六进制无符号填充字符串（如 `114514ab`），这会触发校验失败导致接口返回 `UriStatus=2001`。

### 修复方案
1. 重新在主项目的 [util.ts](file:///d:/daima/doubao-free-api-master/src/lib/util.ts) 中补充并实现 original 版本的 `calculateCRC32(buffer: ArrayBuffer)` 方法，确保正确返回前导零填充的 8 位 16 进制字符串。
2. 将 `image-uploader.ts` 和 `video-uploader.ts` 还原为调用 `util.calculateCRC32`。

### 经验与教训
- **外部模块对齐**：从其他地方集成或拷贝代码时，必须仔细验证调用的工具方法（如 `calculateCRC32` 与 `crc32`）命名是否在当前项目中完全一致，避免由于接口命名微小差异导致运行时崩溃。
- **强化本地链路测试**：高开销/复杂调用链路（如图片和视频多段上传）在做重构或打包合并后，应编写健全的测试脚本模拟全流程，以便及早抓到类似拼写或引用未定义方法的错误。

---

## Bug #36: 浏览器托管账号由于 Token 为空导致 releaseToken 释放错误账号，从而导致特定账号永久卡在繁忙 (BUSY) 状态

**日期**：2026-06-19

### 问题描述
在使用多个浏览器托管账号（`authMode: manual_browser_login`）时，对其中任意账号发起图片/视频生成请求后，该账号的状态在请求结束后会永久卡在 `BUSY`（繁忙）状态。在管理后台页面上，即使刷新页面或终端显示冷却完毕，其状态依然卡在繁忙，而另一个毫无关系的浏览器账号却错误地进入了冷却和空闲状态。

### 根本原因
1. **浏览器账号 Token 缺省为 `""`**：在创建浏览器托管渠道时，由于没有立即提供真实的 API Key/Session ID，其 `token` 字段默认为空字符串 `""`。
2. **多账号 Token 冲突**：当配置了多个浏览器账号且尚未全部登录，或者登录已过期时，它们在 `this.accounts` 数组中的 `token` 都是 `""`。
3. **按 Token 匹配时“指鹿为马”**：请求结束时，路由层调用 `releaseToken(account.token)`（实际参数为 `""`）。`AccountManager` 内部通过 `this.accounts.find(a => a.token === token)` 去查找匹配的账号，由于是按空字符串查找，它永远只能匹配到**数组中第一个** token 为空字符串的浏览器账号（比如 Account A），并将其释放，而**实际执行请求并被锁定的另一个账号**（比如 Account B）则因无法被匹配到，状态永远留在了 `BUSY` 状态。

### 修复方案
1. **为无 Token 账号赋予唯一标识兜底**：
   - 修改 [account-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/account-manager.ts)：在 `addAccount` 新增账号和 `loadAccounts` 加载持久化账号时，如果账号的 `token` 为空，则默认使用账号的 `id`（UUID）作为其 `token`。
   - 当浏览器账号成功探活/登录获取到真实的 `sessionid` 时，会自动覆盖为此真实 `sessionid`（仍然保持唯一性）。
2. **提升 `releaseToken` 查找的健壮性**：
   - 改进 `releaseToken` 和 `setTimeout` 内部的对象查找机制，优先通过传入的参数进行 `id` 查找，如果查找不到，再退回进行 `token` 查找。这样即使外面传入的是 `id` 还是 `token` 都能精确解除锁定，避免因空值引起释放混乱。

### 经验与教训
- **全局唯一字段不应允许空字符串冲突**：在以某个关键字段（如 Token、Email、Username）作为资源查找或哈希的 Key 时，如果有多个实例的该字段为空，必须使用唯一 ID（如 UUID）进行兜底填充，否则基于 Key 查找和更新的状态机必定会导致“指鹿为马”的严重 Bug。
- **状态流转多用 ID 替代 Token**：在业务逻辑路由层与底层状态机交互（锁/释放）时，推荐传递更具唯一性和不可变性的 `id`，而非可能发生动态变动或为空的凭证/Token。

3. **彻底隔离浏览器托管账号与 API 渠道状态锁**：
   - 在 `getAccountByToken`、`releaseToken` 查找方法中添加了 `!this.isBrowserManagedAccount(a)` 过滤，确保 API 接口调度（对话/绘图等）仅匹配和操作标准 API 渠道账号，完全排除只用于保活/探活的浏览器托管账号的状态干涉。
   - 同时将 `getAccountsData` 的调试日志输出过滤掉浏览器托管账号，保持排查日志的精简和纯粹。

---

## Bug #37: 豆包Pro模型非流式对话响应中跳过删除会话

**日期**：2026-07-03

### 问题描述
在使用 `doubao-pro` 模型发起非流式（`stream: false`）对话请求时，系统日志频繁报 `[warning][chat.ts] 跳过删除会话，因为 convId 为空或无效`，且用户在账号的网页端能看到遗留的历史对话，无法按预期自动清理会话。

### 根本原因
在 `src/api/controllers/chat.ts` 的 `receiveStream` 函数（用于在后台接收完整的流响应并返回非流式结果给客户端）中，忽略了 `STREAM_MSG_NOTIFY` 和 `FULL_MSG_NOTIFY` 两个关键事件，并直接 `return;`。这两个事件包含会话在豆包服务端的 `conversation_id`。因为忽略了它们，导致 `data.id` 保持为空，最终在 `createCompletion` 完结触发 `removeConversation` 时由于没有有效的 `convId` 而跳过删除，导致网页端残留历史对话。

### 修复方案
在 `receiveStream` 的事件流解析中，针对 `STREAM_MSG_NOTIFY` 和 `FULL_MSG_NOTIFY` 事件添加解析逻辑，从而正确提取 `conversation_id` 并赋值给 `data.id`，与流式响应逻辑 `createTransStream` 保持一致：
```typescript
                if (event.event === "STREAM_MSG_NOTIFY" || event.event === "FULL_MSG_NOTIFY") {
                    const rawResult = _.attempt(() => JSON.parse(event.data));
                    if (!_.isError(rawResult)) {
                        const cid = rawResult?.meta?.conversation_id || rawResult?.message?.conversation_id;
                        if (cid && !data.id) {
                            data.id = cid;
                        }
                    }
                    return;
                }
```

### 经验与教训
- **非流式与流式分支的行为一致性**：在封装和对接同一端点时，无论流式还是非流式接收，都必须对底层的流协议保持完全相同的元数据解析逻辑，确保像 `conversation_id` 这样关键的生命周期控制字段在两个分支中都能被正确捕捉和处理。


## Bug #38: 豆包视频生成异步任务超时错误处理与用量扣费缺陷

**日期**：2026-07-11

### 问题描述
在使用 `/video/generations/async` 异步视频生成接口时，由于生成时间长导致后台轮询超时后，系统的任务状态（`task.status`）依然被错误地标记为 `"succeeded"`（成功），但结果中的 `media` 数组为空。由于状态被判定为成功，调用端的计费/用量系统会错误地执行扣费扣次数。

### 根本原因
在 `src/api/controllers/video.ts` 的 `createVideoCompletion` 中，如果视频轮询结果为空（超时），原逻辑仅仅在内容后面拼了 `(获取视频结果超时，请稍后在历史记录中查看)` 字样：
```typescript
} else {
    initialAnswer.choices[0].message.content += "\n\n(获取视频结果超时，请稍后在历史记录中查看)";
}
```
这导致接口没有抛出任何异常，而是以正常数据包返回。后台媒体任务管理器 `media-task-manager.ts` 的 `runTask` 拦截不到任何错误，从而将该任务更新为 `"succeeded"` 成功状态，进而导致客户端调用逻辑执行扣费扣次数。

### 修复方案
在 `createVideoCompletion` 的超时 `else` 分支中，直接抛出 `APIException`，确保轮询失败被 `mediaTaskManager` 捕获并将任务正确标记为 `"failed"`，返回超时提示。
```typescript
} else {
    throw new APIException(
        EX.API_REQUEST_FAILED,
        "获取视频结果超时，请稍后在历史记录中查看"
    );
}
```

### 经验与教训
- **非正常完成不能以 Success 响应**：轮询超时或缺失产物是业务逻辑上的失败，必须通过抛出异常或者设定标志位在框架层面标识为失败，绝不能带着空数据或提示信息当作成功响应返回。
- **与计费系统对齐状态机**：API 的返回状态直接影响计费系统。如果包含媒体产出的任务发生了零媒体产出，状态必须回执为 failed 以配合外部系统防止误扣费。


## Bug #39: 豆包 SSE 响应 STREAM_ERROR (rate limited) 未识别导致误报 RETRY_GENERATION_EMPTY

**日期**：2026-07-30

### 问题描述
当豆包账号或 IP 触发频率限制/人机验证时，豆包后台在 SSE 流中返回 `event: STREAM_ERROR` 并且 JSON 数据字段为 `error_code: 710022004, error_msg: "rate limited"`。之前系统报错为掩盖真实原因的 `RETRY_GENERATION_EMPTY: 会话 ID 为空且内容为空`。

### 根本原因
`video.ts` 中的 `receiveStream` 和 `createTransStream` 解析器只检查了 `rawResult.code`，而豆包返回的错误事件字段是 `error_code` 和 `event: STREAM_ERROR`。由于 `rawResult.code` 为 `undefined`，解析器未拦截到错误，流静默关闭后触发了兜底校验 `RETRY_GENERATION_EMPTY`。

### 修复方案
在 `receiveStream` 和 `createTransStream` 解析器中增加对 `rawResult.error_code` 和 `event === "STREAM_ERROR"` 的专门拦截：
- 提取 `error_code` 与 `error_msg`（如 `710022004-rate limited`）。
- 明确抛出 `[请求doubao失败]: rate limited (账号触发豆包频率限制或人机验证)` 提示，避免被误判定为会话 ID 缺失。

### 经验与教训
- **上游错误字段兼容性**：上游 SSE 流可能使用 `error_code`/`error_msg` 或 `code`/`msg` 不同的字段结构表示错误，必须同时做兼容校验。
- **防止底层错误被兜底异常吞没**：对于各种非 200 业务事件（如 `STREAM_ERROR`），应第一时间优先识别并抛出上游真实错误信息。


## Bug #40: 豆包视频生成响应带水印与无水印直链获取逻辑升级

**日期**：2026-07-30

### 问题描述
之前的 `video.ts` 从 `/im/chain/single` 接口拿到的 `download_url` 实际上指向的是抖音预览推流节点 (`douyinvod.com`)，带有 `&lr=video_gen_watermark_dyn` 参数，导致下载保存到本地 `data/media/videos/media-xxxx.mp4` 的视频文件右下角始终印有豆包官方水印。同时原有的 `/samantha/video/get_play_info` 旧接口已无法返回无水印原片。

### 根本原因
豆包的无水印高清原片不再存放在常规推流节点中，而是托管在豆包云盘空间（Samantha AISpace）。如果不通过 AISpace 3 步 API 获取专属下载节点，得到的视频流就始终附带 `lr=video_gen_watermark` 水印参数。

### 修复方案
1. 在 `video.ts` 中升级 `getVideoPlayInfo` 为 3 步 Samantha 空间 API：
   - 步骤一：请求 `POST /samantha/aispace/homepage` 锁定作品根目录 `id`。
   - 步骤二：请求 `POST /samantha/aispace/node_info` 通过 `vid` 匹配拿到视频的 `nid`。
   - 步骤三：请求 `POST /samantha/aispace/get_download_info` 换取 `videoweb-download.doubao.com` 域名下的全画质无水印直链。
2. 增加了 `stripVideoWatermarkUrl` 正则过滤器作为兜底，当空间 API 未匹配到时自动去除 URL 中的 `&lr=video_gen_watermark` 参数。


---

## Bug #41: 飞书多维表格自动建表提示 TableNameDuplicated (code: 1254013) 导致脚本致命崩溃

**日期**：2026-07-30

### 问题描述
在运行飞书热点数据清洗脚本 `3.py` 时，脚本提示 `⚠️ [Feishu Bitable] 未在 Base 中找到表名为 '2026-07-29' 的表，将发起创建...`，随后触发异常崩溃：`RuntimeError: 飞书 Base 自动初始化数据表失败... 错误: 创建数据表失败: TableNameDuplicated (code: 1254013)`。但用户确认在飞书 Base 中实际上已经存在该日期表格。

### 根本原因
1. **飞书获取数据表列表 API 分页限制**：飞书的 `GET /bitable/v1/apps/{app_token}/tables` 接口默认返回第一页（最多 20 张）表格。原代码只进行了一次简单调用，未处理分页参数 `page_token` 和 `has_more`。当 Base 中的表格数量超过 20 张时，排在后续页面的目标数据表（如 `'2026-07-29'`）无法被匹配到，导致脚本误判为“表不存在”。
2. **建表冲突缺乏容灾重试**：当脚本发起创建表请求时，飞书返回 `TableNameDuplicated` (code: 1254013) 错误。原代码未对此错误码进行捕获和重试检索，直接抛出 `RuntimeError` 终止了脚本运行。

### 修复方案
1. **实现分页全量检索**：新增 `fetch_all_tables(token)` 函数，使用 `while has_more:` 循环读取飞书多维表格列表的所有分页数据（`page_size=100`），确保扫描 Base 中的全量表格。
2. **增加 TableNameDuplicated 重名容灾恢复**：在 `get_or_create_table` 尝试创建新表时，如果捕获到 `code == 1254013` (TableNameDuplicated) 错误，再次调用 `fetch_all_tables` 重新全量扫描匹配表格，找到 `table_id` 后返回并正常继续业务，不再中断脚本。
3. **文件头部注释同步**：更新 `3.py` 头部的核心职责说明，确保文档与实际代码行为完全一致。

### 经验与教训
- **列表查询必须处理分页**：任何涉及第三方开放平台列表拉取接口（如飞书 Bitable、GitHub API、AWS API 等），都必须预留分页处理（`page_token`/`cursor`/`page`），切勿假设总数据量不会超过单页上限（如 20 条）。
- **幂等性与重名容灾**：对于“获取或创建”类操作（Get-or-Create），建表/建目录接口的“已存在”错误（如 `TableNameDuplicated`、`FileExists`）应作为正常可恢复的边界路径处理，通过重试检索实现操作的强幂等性。


---

## Bug #42: 豆包油猴脚本原图列表防盗链破图与卡片网格布局重观

**日期**：2026-08-02

### 问题描述
油猴脚本提取的无水印原图在弹窗中因跨域和防盗链 Referer 导致 `<img>` 预览坍塌破图，且用户希望以清晰不挤压的 2~3 列独立卡片样式展示缩略图，并配有直观的【下载原图】和【放大预览】按钮。

### 根本原因
1. **防盗链阻断**：字节 ImageX 原图节点拦截了 `doubao.com` 的默认 Referer，无 `referrerpolicy="no-referrer"` 属性会导致图片记载失败。
2. **CSS 独立隔离保护**：原 DOM 缺乏 `!important` 强制约束，被宿主页面默认规则覆盖了盒模型和显示高度。

### 修复方案
1. **防盗链 referrerpolicy 保护**：给所有 `<img>` 标签补充 `referrerpolicy="no-referrer"`，并加入 `onerror` 容灾占位逻辑。
2. **独立卡片网格（Card Grid）**：采用 `grid-template-columns: repeat(auto-fill, minmax(260px, 1fr))` 2~3 列高颜值独立卡片，卡片上方为 180px 缩略图，下方包含高亮【⬇️ 下载原图】、【🔍 放大】和【📋 复制】按钮。
3. **全屏灯箱**：保留全屏大图全景预览灯箱。

### 经验与教训
- **防盗链 HTTP Referer 处置**：油猴脚本或跨域图片提取必须显式指定 `referrerpolicy="no-referrer"`，防止 CDN 防盗链导致图片破图。
- **独立 CSS 样式强制重置**：插入油猴全局 DOM 时，应用 `!important` 保护盒模型与 Display 属性，避免被宿主页面的 CSS 重写。

---

## Bug #44: 结构化请求日志 GET 路由 404 响应及生图接口 stream 校验异常报错

**日期**：2026-08-24

### 问题描述
1. 管理后台前端在加载/切换至“请求日志”页面时，浏览器与服务端控制台频繁上报 `GET /admin/request-logs?page=1&pageSize=20... 404 Not Found` 错误。
2. 在“模型测试”页面测试生图模型（如 Seedream 5.0 Lite / doubao-image）时，控制台抛出 `Params body.stream invalid: [Mismatch]` 异常。

### 根本原因
1. **路由节点对象配置错位**：
   - 在 `src/api/routes/admin.ts` 中，`'/admin/request-logs'` 和 `'/admin/request-logs/:id'` 的 GET 路由被误放在了 `post: { ... }` 节点内部，导致所有发往该路径的 HTTP `GET` 请求无法被正确路由匹配，返回 404 Not Found。
2. **生图接口强校验必填 stream 参数**：
   - 在 `src/api/routes/images.ts` 的请求参数校验规则中，硬编码指定了 `.validate('body.stream', _.isBoolean)`。
   - 当调用方发送的生图 Body 中未包含 `stream` 属性（`body.stream` 为 `undefined`）时，`_.isBoolean(undefined)` 判定为 `false` 并直接抛出 `Params body.stream invalid` 异常。

### 修复方案
1. **修正路由节点归属**：
   - 将 `src/api/routes/admin.ts` 中的 `'/admin/request-logs'` 和 `'/admin/request-logs/:id'` 路由移动至 `get: { ... }` 节点对象内，确保与 `/admin/accounts` 等 GET 路由保持一致。
2. **放宽可选 stream 校验与前端兼容**：
   - 修改 `src/api/routes/images.ts` 中的校验规则为 `.validate('body.stream', (v) => _.isUndefined(v) || _.isBoolean(v))`。
   - 在 `public/js/admin.js` 前端发起的生图测试 Payload 中显式添加 `stream: false` 属性。

### 经验与教训
1. **Koa/Express 对象路由嵌套审计**：向复杂路由声明文件新增 API 时，需仔细核对导出的 HTTP Method 分割层（`get` / `post` / `delete`），避免路由错放。
2. **REST API 可选参数校验容错**：非必填的 Boolean/String 标量在路由层校验时，务必加上 `_.isUndefined(v)` 保护逻辑。

---

## Bug #45: 旧版 HTTP 日志混入结构化请求日志列表导致渲染为“未知/进行中/时间戳”格式

**日期**：2026-08-24

### 问题描述
在管理后台“请求日志”页面中，列表中第一条为新生图的正确记录，但下方出现了 13 条异常记录：操作为空、Token 字段显示“未知”、状态 Tag 统一渲染为黄色的“进行中”、时间显示为一串 Unix 毫秒数字（如 `1787545206808`）。

### 根本原因
1. **老旧历史日志格式混淆**：
   - 磁盘文件 `data/request-logs.json` 中保存了以往系统自动记录的底层 HTTP 请求（如发往后台的 `GET /admin/request-logs`、`GET /admin/models` 等），其字段定义为 `path`, `method`, `status` (数字 200), `timestamp` (数字毫秒) 等。
2. **缺乏前端模板数据兼容约束**：
   - 新日志页面期望的结构为包含 `action` (字符串如 `generate_image`), `status` ('completed'/'failed'), `tokenSummary`, `timestamp` (格式化日期字符串) 的标准对象。
   - 当反序列化读取历史老数据时，缺乏针对 `action` 字段的拦截校验，老数据由于属性未匹配被渲染成了回退的“未知/进行中/时间戳”占位显示。

### 修复方案
1. **后端 Manager 数据自动过滤清洗**：
   - 修改 `src/lib/request-logger.ts` 的 `init()` 加载逻辑，过滤掉缺乏标准 `action` 字段的非规整历史请求。
2. **持久化数据重置**：
   - 清洗重置 `data/request-logs.json` 文件，仅保留符合标准的 API 业务调用日志。

### 经验与教训
- **持久化数据升级兼容设计**：当系统升级日志数据结构或引入新的结构化 Schema 时，Manager 的反序列化/加载关口必须增加强校验过滤（Data Sanitization），确保历史格式错配的数据不会混入新的前端 UI 展示中。

---

## Bug #46: 切换主题颜色后路由 Watcher 缺失导致点击侧边栏菜单无响应

**日期**：2026-08-24

### 问题描述
用户在管理后台点击右上角切换主题颜色（如在简约米白与高奢黑金之间切换）后，如果不手动刷新页面，点击侧边栏其他菜单项（如“模型管理”、“统计分析”等）页面没有任何响应，卡在当前视图。

### 根本原因
1. **全局 activePage 监听器覆盖遗失**：
   - 在先前集成 `request-logs` 的侦听器时，新写的单点 `watch(activePage, ...)` 逻辑替代了原有的全局路由监听器。
   - 原有的全局监听器负责在 `activePage` 变化时同步更新 `window.location.hash` 并调用 `refreshIcons(50)` 刷新图标与激发 Vue 重新排版。遗失该全局 Watcher 后，`activePage` 变化无法同步驱动 UI 切换。
2. **缺乏 HashChange 原生事件兜底**：
   - 当用户点击 `<a :href="'#' + item.id">` 标签更改 URL Hash 时，Vue 实例没有挂载 `hashchange` 事件监听，导致 Hash 与 `activePage` 响应式变量解绑脱节。

### 修复方案
1. **重构受控单向 switchPage 页面切换控制**：
   - 在 `public/js/admin.js` 中新增受控的 `switchPage(pageId)` 方法，专门负责安全的单向 Hash 更新 `history.replaceState` 与 `activePage.value` 赋值，彻底拆除 `watch(activePage)` 与原生 `hashchange` 事件间无限递归死循环的链条。
2. **侧边栏导航点击隔离**：
   - 将 `public/admin.html` 侧边栏菜单点击事件改为 `@click.prevent="switchPage(item.id)"`，切断浏览器 Anchor 原生跳转与 Vue 变量更新的竞争干扰。

### 经验与教训
- **避免 SPA 中 Watcher 与 hashchange 双向联动死循环**：在无路由框架（仅纯 Vue3 + Hash）的单页应用中，不可同时使用 `watch(activePage, setHash)` 和 `on('hashchange', setActivePage)`，这必然会在特定点击操作后陷入无限互扣死循环。应当使用单向受控的 `switchPage(id)` 方法进行统一派发。

---

## Bug #47: Lucide JS 原生 DOM 替换导致 Vue 虚拟节点 (VNode) 错配崩溃

**日期**：2026-08-24

### 问题描述
控制台频繁抛出：
- `TypeError: Cannot read properties of null (reading 'insertBefore')`
- `TypeError: Cannot read properties of null (reading 'nextSibling')`
- `TypeError: Cannot set properties of null (setting '_assign')`

触发条件为：当点击主题切换或触发数据刷新时，一旦执行过切换，后续导致页面渲染树彻底卡死，点击任何侧边栏菜单无法切出页面。

### 根本原因
1. **第三方库与 Vue DOM 控制权冲突**：
   - 切换主题按钮 `<i :key="isDark" :data-lucide="...">` 和 Toast 提示框等节点被 `window.lucide.createIcons()` 原生 JS 强制调用 `replaceWith()` 替换成了新生成的 `<svg>` 节点。
2. **VNode 查找宿主失败**：
   - Vue 在内部执行 Patch 比对与更新时，找不到被 Lucide 篡改销毁的真实 DOM `<i>` 节点，导致在 `insertBefore` / `_assign` / `_vei` 阶段抛出 `null` 引用空指针异常，进而破坏了 Vue 3 的局部组件渲染树。

### 修复方案
1. **Vue 敏感节点替换为 Inline SVG**：
   - 将 `admin.html` 中的主题切换按钮、Toast 图标等响应式易变节点替换为干净的原生 Vue `<svg>`，消除对 Lucide 外部插件的 DOM 依赖。
2. **构建 Safe Guard 防护屏障**：
   - 在 `admin.js` 的 `refreshIcons()` 执行逻辑中包裹 `try { ... } catch (e) {}` 容错隔离，彻底杜绝任何原生图标替换过程中的 DOM 异常向上冒泡击穿 Vue 核心实例。

### 经验与教训
- **声明式 UI 框架严禁混用原生 DOM 替换插件**：在 Vue / React 等 Virtual DOM 驱动的项目中，杜绝使用会在 `body` 内直接修改或替换由框架管理的 DOM 节点的第三方库（如 Lucide 的 `createIcons()`）。涉及动态响应的图标，应统一采用封装的 Inline SVG 组件，从根源上保障渲染安全。

---

## Bug #48: SSE 对话流结束阶段触发 ERR_STREAM_WRITE_AFTER_END 报错

**日期**：2026-08-24

### 问题描述
服务端日志抛出：
`Error [ERR_STREAM_WRITE_AFTER_END]: write after end at flushToolBuffer (chat.ts:2096:21) at chat.ts:2231:17`

### 根本原因
1. **`flushToolBuffer` 重复派发**：
   - 上游豆包 SSE 响应在生成尾声会依次发出 `event_type == 2003` 与 `result.is_finish == true` 两个结束事件。`chat.ts` 中缺失防重开关，导致 `flushToolBuffer` 被重复调用。
2. **流关闭状态未校验**：
   - 第二次进入 `flushToolBuffer` 时，`transStream` 已经在第一次调用时被 `.end("data: [DONE]\n\n")` 关闭，但 `transStream.write(...)` 依然被盲目执行，引发 Node.js WritableStream 的 `ERR_STREAM_WRITE_AFTER_END` 崩溃。

### 修复方案
1. **增加防重标记 (`hasFlushed`)**：
   - 在 `flushToolBuffer` 入口处添加 `hasFlushed` 状态锁，首次冲刷完成后设为 `true`，防止二次触发。
2. **挂载 `isStreamWritable` 流状态安全校验**：
   - 在所有 `transStream.write(...)` 之前强校验 `!stream.closed && !stream.writableEnded && !stream.destroyed`，彻底保障 Node.js 流写入安全。

### 经验与教训
- **Node.js 可写流 (WritableStream) 写入防护**：向客户端推送 EventStream 时，必须在调用 `.write()` 和 `.end()` 前判断 `stream.writableEnded` 与 `stream.closed`，且关键回调逻辑必须设置单次执行标记（Once Guard），防止网络抖动或事件重发触发 Write After End 崩溃。

---

## Bug #25: 对话接口流式响应 (stream: true) 未写入请求日志

**日期**：2026-08-24

### 问题描述
在测试页面或通过 API 进行对话打字机流式交互 (`stream: true`) 时，后台「请求日志」列表完全没有生成记录，只有非流式或生图接口才有日志。

### 根本原因
1. **流式分支日志缺失**：路由 `src/api/routes/chat.ts` 中仅在非流式的 `else` 分支写了 `requestLogger.addLog`，而在流式分支 (`if (stream)`) 中建立 SSE 流后直接退出，未监听流的完成与异常事件。
2. **字段定义不一**：原非流式日志使用了 `durationMs`、`requestPayload`、`responseReply`，与 `request-logger.ts` 中期望的 `duration` (秒)、`requestData`、`responseData` / `status` 等结构不相符。

### 修复方案
1. 在 `chat.ts` 的 `if (stream)` 分支中监听流的 `data` 收集数据，并在 `end` / `close` / `error` 事件触发时，调用 `requestLogger.addLog` 记录完整日志，同时规避重复记录。
2. 规范非流式与流式的 `addLog` 字典字段，确保耗时 `duration` 统一为秒、请求与响应体为 `requestData` / `responseData`。

### 经验与教训
- **流式请求异步生命周期追踪**：对于 SSE / 长连接流式接口，日志记录必须挂载在流结束（`end` / `close`）的回调回调中，不能随 HTTP 路由主函数直接返回而跳过。

---

## Bug #26: 请求日志关联渠道账号 ID 与备注 (Remark) 动态响应展示

**日期**：2026-08-24

### 问题描述
管理员在后台「请求日志」中无法精准辨识本次 API 请求是由哪个渠道账号发起的（之前仅固定显示账号名称），且如果后续在「渠道管理」中修改了账号的“备注”信息，历史日志无法同步联动更新最新的备注。

### 根本原因
1. 日志模型 `RequestLogEntry` 缺少 `accountId` 关联主键，且生成日志时未记录具体的 `account.id`。
2. 日志列表查询接口（`requestLogger.getLogs`）仅静态返回固化的文本字符串，未与账号管理器 `AccountManager` 联动解绑。

### 修复方案
1. **持久化 `accountId`**：在 `RequestLogEntry` 接口和四个核心路由 (`chat.ts`, `images.ts`, `video.ts`, `music.ts`) 的 `requestLogger.addLog` 调用中，记录触发该请求的账号主键 `accountId: account.id`。
2. **账号管理器解析扩展**：在 `AccountManager` 中实现 `getAccountDisplayName(idOrToken)` 辅助方法，优先读取账号最新的 `remark` (备注)；若无备注则展示 `name` 或 `id`。
3. **动态实时解析**：在 `requestLogger.getLogs()` 分页响应时，就地根据 `accountId` 实时解算 `tokenSummary`。从而使得日志列表中的渠道名称始终与账号库保持联动——有备注显示备注、无备注显示 ID/名称，且改动备注后所有历史日志实时同步更新。

### 经验与教训
- **主键关联优于快照硬编码**：涉及实体展示信息的日志，在数据层应优先保留实体 ID（如 `accountId`），在展示层进行动态 View-Model 补全。这样不仅省空间，而且能天然支持实体的属性更新与全局别名联动。

---

## Bug #27: 白色 UI (浅色模式) 下日志详情弹窗深灰背景与低对比度文本修正

**日期**：2026-08-24

### 问题描述
在白色 UI（浅色主题模式）下查看「日志详情」弹窗时，弹窗头部、基本信息网格及底部按钮区域背景被硬编码为了深灰黑色（如 `bg-slate-900`），且网格内部文本使用了灰色文字（`text-slate-500` / `text-slate-300`），导致在浅色主题下背景过深且文字无法看清。

### 根本原因
弹窗模板 `public/templates/request-logs.html` 中硬编码了深色类名 `bg-slate-900/60`、`bg-slate-900/40` 及 `bg-slate-900/80`，没有针对浅色 UI（白色模式）与深色 UI（黑金模式 `dark:`）做显式样式区分。

### 修复方案
在 `request-logs.html` 中为弹窗容器、头部、基本信息卡片及底部栏全面应用 `dark:` 前缀响应式适配：
1. **头部与底部**：使用 `bg-slate-100/70 dark:bg-slate-900/60` 与 `bg-slate-100/70 dark:bg-slate-900/80`，浅色模式呈现清爽明亮的白灰色，黑金暗黑模式下保持原样。
2. **基本信息网格**：背景改为 `bg-slate-100/80 dark:bg-slate-900/40`，文字优化为浅色模式下 `text-slate-800` 高对比度黑色，深色模式下 `dark:text-slate-200` 亮色。
3. **关闭按钮**：采用 `bg-slate-200 hover:bg-slate-300 text-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-white`，保障双模式下的极佳视觉体验。

---

## Bug #28: 渠道动态插件化注册与模型分类整合优化

**日期**：2026-08-25

### 问题描述
1. 每次接入新 API 平台（如抖音妙响）都需要手写前端单选框、硬编码 `AccountType` TS 类型与 Router if-else 判定。
2. 添加渠道弹窗的“支持模型”下拉框混杂了所有渠道模型（如选豆包时可选即梦模型），容易选错。
3. 渠道选择卡片占用弹窗很大空间；模型管理界面缺乏平台/渠道 Tag 筛选，即梦模型与通用模型分开在不同菜单项中不够统一。

### 根本原因
1. 渠道类型被硬编码为 `"doubao" | "openai" | "jimeng"`，没有抽象统一的 Driver 插件注册机制。
2. 添加渠道弹窗的模型 `<datalist>` 缺少根据当前选择的 `newAcc.type` 的动态过滤。
3. `accounts.html` 中的渠道类型使用的是固定大卡片，占用空间大；`models.html` 缺乏按渠道筛选的选项。

### 修复方案
1. **抽象 Provider Plugin 架构**：新建 `ProviderRegistry`，开放 `registerDriver()`，将账号类型改为可扩展 `string` 类型，并通过 `GET /v1/admin/providers` 接口给前端提供可用的渠道元数据。
2. **弹窗下拉框改造与模型联动**：
   - 将“渠道类型”改为精简的 `<select>` 下拉选择框。
   - 实现 `filteredAvailableModels` 响应式计算属性，根据选定的渠道类型自动过滤出该渠道支持的模型。
3. **模型管理全流重构**：
   - 增加渠道 Tab 分类筛选 `[全部模型] [豆包] [抖音妙响] [即梦] [OpenAI]`。
   - 增加类型 Badge 徽章（💬对话/🎨绘画/🎬视频/🎵音乐）。
   - 无缝平滑合并即梦模型（切到即梦 Tab 时显示 CN/US/ASIA 区域映射），底层 API 透明兼容。

---

## Bug #29: 浏览器账号自定义目标网址 (Target URL) 与 API 探活开关控制

**日期**：2026-08-25

### 问题描述
1. 之前的浏览器账号统一硬编码默认打开豆包页面 `https://www.doubao.com/chat/`，无法适配其他平台（如抖音妙响或即梦网页端）。
2. 在浏览器账号探活时，默认必定会向豆包发送 Chat 请求进行测试。但对于某些只需登录并抓取 Cookie / Token 的账号（如妙响、绘画等账号），强制进行 Chat 探活既不适用，又容易产生误报。

### 根本原因
1. 浏览器账号模型 `Account` 缺乏 `targetUrl` 属性配置，打开和热机方法硬编码使用了 `DEFAULT_TARGET_URL`。
2. 探活路由 `/admin/browser-accounts/:id/probe` 强制调用了 `probeAccountViaApi` 发起 Chat 测试，缺少探活模式控制开关。

### 修复方案
1. **数据模型扩充**：在 `Account` 中增加 `targetUrl?: string;` 和 `enableProbe?: boolean;`。
2. **浏览器探活/热机适配**：在 `openProfile`、`captureProfileSnapshot` 和 `warmupProfile` 中，优先使用账号指定的 `targetUrl`（留空则默认 `https://www.doubao.com/chat/`）。
3. **探活路由条件拦截**：在 `/admin/browser-accounts/:id/probe` 中判定 `enableProbe !== false`：
   - 开启时：执行阶段一（页面热机与 Cookie 同步）+ 阶段二（Chat API 探测）。
   - 关闭时：仅执行阶段一（页面热机与 Cookie 同步），直接返回 `已同步 Cookie (未开启 API 探活)`，跳过 Chat API 校验。
4. **前端 UI 表单扩展**：
   - 弹窗增加“目标网址 (Target URL)”输入框和“开启 Chat API 探活”复选框。
   - 表格列表中新增 `🌐 Target URL` 展现和 `[ API 探活 / 仅同步 Cookie ]` 模式 Badge。

---

## Bug #30: 系统全局配置补齐“音乐生成超时 (秒)”控制项

**日期**：2026-08-25

### 问题描述
系统之前在 `system-config.ts` 中写死了音乐生成默认超时 180 秒，但在前端管理后台「系统设置」页面中，仅有“视频生成超时 (秒)”配置项，缺少“音乐生成超时 (秒)”的可视化配置与持久化保存机制。

### 根本原因
1. 账号管理器 `Settings` 接口及默认值缺失 `musicTimeout` 字段。
2. `miaoxiangmusic.ts` 控制器轮询超时逻辑未优先读取 `AccountManager.getSettings()` 配置。
3. `settings.html` 界面缺少音乐超时的输入框。

### 修复方案
1. **数据结构扩展**：在 `Settings` 接口和默认 `settings` 对象中加入 `musicTimeout: 180000`。
2. **控制器逻辑对齐**：修改 `miaoxiangmusic.ts` 的 `pollForCompletedWorks` 函数，优先使用 `AccountManager.getSettings().musicTimeout`。
3. **前端 UI 表单添加**：在 `settings.html` 中「视频生成超时 (秒)」旁新增「音乐生成超时 (秒)」表单项，支持在后台自由配置并保存。

---

## Bug #31: 抖音 CDN 防盗链 (Referer: 403) 导致前端音乐无法播放与下载失败

**日期**：2026-08-25

### 问题描述
1. 在管理后台测试页面（Playground）或日志详情中生成的抖音妙响音乐直链，无法在 `<audio>` 播放器中播放。
2. 点击“下载原文件”会弹出 403 Forbidden 拒绝访问错误页面，但直接复制链接在 Python 或无 Referer 的标签页中能正常访问。

### 根本原因
1. **CDN 防盗链限制**：抖音 VOD 视频/音频 CDN 域名 (`*.douyinvod.com`) 设置了 Referer 防盗链校验。当浏览器从管理后台 `http://localhost:3000/` 发起 `<audio>` 加载或跨域 `<a>` 标签下载时，自动携带了 `Referer: http://localhost:3000/`，被 CDN 判定为非法盗链并直接返回 403。
2. **下载与媒体解析缺失**：
   - 跨域 URL 上使用普通 `<a href="..." download>` 无法触发下载，且被 Referer 防盗链拦截报 403。
   - 测试页面（Playground）在打字机流式响应或常规对话模式下，未将 Markdown 文本里的音视频/图片 URL 自动解析并渲染为媒体卡片。

### 修复方案
1. **页面全域移除 Referer 泄露**：在 `admin.html` 头部加入 `<meta name="referrer" content="no-referrer">`，并在所有 `<audio>`、`<img>`、`<video>` 及 `<a>` 标签上补充 `referrerpolicy="no-referrer"` 和 `rel="noreferrer"`。
2. **无防盗链安全下载函数**：新增 `downloadMediaFile(url, filename)` 函数，通过 `fetch(url, { referrerPolicy: "no-referrer" })` 拉取文件 Blob 触发原生下载弹窗，绕过防盗链阻断。
3. **文本/Markdown 智能媒体提取**：实现 `extractMediaFromText` 正则提取函数，不管是哪种模型响应，自动提取 `.mp3`、`audio_mpeg`、`douyinvod.com` 等直链并在测试页面卡片区实时生成 `<audio>` 播放器。

---

## Bug #32: 浏览器账号编辑 `targetUrl` 与 `enableProbe` 设置保存后丢失问题

**日期**：2026-08-26

### 问题描述
在管理后台「浏览器账号」编辑弹窗中输入自定义“目标网址 (Target URL)”或取消勾选“开启 Chat API 探活”后，点击保存并再次打开弹窗或刷新页面，发现修改未被记住，依然回退为默认的空目标网址（打开豆包）和默认开启探活状态。

### 根本原因
在 `AccountManager` (`src/lib/account-manager.ts`) 中，虽然 `Account` 接口扩充了 `targetUrl` 和 `enableProbe` 属性，但在以下 4 个关键生命周期节点遗漏了对这两个字段的处理：
1. `loadAccounts()`：从 `data/accounts.json` 磁盘加载数据时未读取 `s.targetUrl` 和 `s.enableProbe`。
2. `saveAccounts()`：持久化 `toSave` 数组时未序列化 `targetUrl` 和 `enableProbe` 导致落盘丢失。
3. `getBrowserAccountsData()`：给前端返回浏览器账号列表 API 时未包含 `targetUrl` 和 `enableProbe` 属性。
4. `addAccount()` / `updateAccount()`：创建新账号与更新账号逻辑中未对 `targetUrl` 和 `enableProbe` 进行赋值与格式校验。

### 修复方案
在 `AccountManager` 对应的方法中补齐 `targetUrl` 和 `enableProbe` 字段全流程链条：
1. `loadAccounts()`：反序列化 `s.targetUrl || ""` 及 `s.enableProbe !== undefined ? s.enableProbe : true`。
2. `saveAccounts()`：将 `targetUrl: a.targetUrl` 和 `enableProbe: a.enableProbe` 显式导出存盘。
3. `getBrowserAccountsData()`：补齐 `targetUrl` 和 `enableProbe` 字段返回给前端 Vue 界面。
4. `updateAccount()`：对 `updates.enableProbe` 转为布尔值，对 `updates.targetUrl` 进行空字符串修剪。

---

## Bug #33: 浏览器账号“添加到渠道”未做跨平台智能适配（硬编码为豆包）

**日期**：2026-08-26

### 问题描述
在管理后台「浏览器账号」页面中点击“添加到渠道”按钮时，无论该浏览器账号是抖音妙响、即梦还是豆包，创建出来的渠道均被硬编码为 `type: 'doubao'`，且未填充对应的支持模型与额度标志，导致妙响等平台添加后无法正常路由创作。

### 根本原因
`public/js/admin.js` 中的 `addBrowserStateToChannel` 方法在向 `/admin/accounts` 提交 Payload 时，直接硬编码了 `type: 'doubao'`、`isChat: true`、`isImage: true`、`isMusic: false` 及空 `models` 字符串。

### 修复方案
在 `addBrowserStateToChannel` 方法中引入多平台智能推导机制：
1. **智能识别**：分析浏览器账号的 `targetUrl`、`name` 及 `remark`：
   - 匹配到 `music.douyin.com` / `miaoxiang` / `妙响` / `音乐` -> 推导为 `douyin-miaoxiang` 渠道。
   - 匹配到 `jimeng` / `jianying` / `即梦` -> 推导为 `jimeng` 渠道。
   - 默认推导为 `doubao` 渠道。
2. **能力与模型自动填充**：
   - **抖音妙响**：自动开启 `isMusic: true`，预填充 10 个妙响核心模型（`Sway i5.0`, `SeedMusic i4.0` 等）与音乐配额。
   - **即梦**：自动开启 `isImage: true`, `isVideo: true`，预填充即梦生图与视频模型。
   - **豆包**：自动配置 `isChat: true`, `isImage: true` 与豆包核心模型。

---

## Bug #34: 模型管理中缺失默认预置的抖音妙响 (douyin-miaoxiang) 音乐模型

**日期**：2026-08-26

### 问题描述
在管理后台「模型管理」页面点击“抖音妙响”分类 Tab 时，页面显示“未找到符合条件的模型”，系统中未预置默认的妙响音乐模型列表。

### 根本原因
`ModelManager` (`src/lib/model-manager.ts`) 初始化默认模型 `models.json` 时仅包含了豆包和 Seedream 生图模型，未将抖音妙响的 10 个核心音乐创作模型（`Sway i5.0`、`SeedMusic i4.0`、`TemPolor i3.5` 等）植入默认模型库。

### 修复方案
在 `ModelManager` 中补充 `DEFAULT_MIAOXIANG_MODELS` 预置配置数组，并在 `loadModels()` 时增加自动检测补齐逻辑：
- 自动写入/补齐 10 个妙响音乐模型，归属于 `owned_by: "douyin-miaoxiang"`，类型标注为 `type: "music"`。
- 一旦检测到现有 `models.json` 缺少妙响模型，立即自动持久化保存更新。

---

## Bug #35: 音乐生成完成未增加用量计数及同名/同备注渠道日志区分混淆问题

**日期**：2026-08-26

### 问题描述
1. 妙响音乐生成请求成功返回后，渠道列表中的 `消耗(图/视/音/聊)` 音乐用量 `usageMusic` 依然显示为 `0/100`，未成功自增扣减。
2. 当豆包渠道与妙响渠道设置了相同的备注（例如均备注为 `186`）时，请求日志中 `TOKEN / 渠道` 列仅显示 `186`，容易混淆无法区分具体调用了哪个渠道。

### 根本原因
1. 在 `src/api/routes/music.ts` 路由中，当 `createMusicCompletion` 成功返回后，漏掉了对 `AccountManager.updateAccountUsage(accountId, 'music')` 的调用，导致用量未被写入落盘。
2. `AccountManager.getAccountDisplayName` 之前仅返回 `account.remark`，若多个不同类型的渠道使用了相同备注，则输出结果完全一致。

### 修复方案
1. **用量扣减补齐**：在 `src/api/routes/music.ts` 中引入 `AccountManager.updateAccountUsage(targetAcc.id, 'music')` 调用，生成成功后即刻更新并持久化 `usageMusic` 与 `totalUsage`。
2. **显示格式优化**：重构 `getAccountDisplayName` 函数，输出格式升级为 `名称 (备注)`（如 `妙响 (186)` 与 `豆包 (186)`），使相同备注的不同渠道在请求日志和管理视图中一目了然。

---

## Bug #36: 重启或更新渠道后模型管理中用户配置的模型类型 (type) 重置为默认 "chat"

**日期**：2026-08-26

### 问题描述
在管理后台「模型管理」中修改某些模型（如 `doubao-image`、`doubao-music`、`doubao-video`）的类型为 `image`、`music` 或 `video` 并保存后，每次重启服务或在渠道中增加/编辑账号时，模型类型都会自动还原变回默认的 `chat`（对话）。

### 根本原因
1. 每次系统启动加账号或编辑/新增渠道时，`AccountManager.syncModels()` 会遍历渠道包含的模型 ID 字符串并调用 `ModelManager.addOrUpdateModel()`。
2. 之前 `syncModels()` 调用时硬编码传入了 `type: "chat"`，而在 `ModelManager.addOrUpdateModel()` 的合并对象逻辑中使用了 `{ ...existing, ...config }`，导致 `config.type` ("chat") 强制覆盖了用户已在 `models.json` 中保存的 `existing.type`（如 `image` / `music` / `video`）。

### 修复方案
1. **防止配置被覆盖**：在 `ModelManager.addOrUpdateModel()` 的合并模式 (`mergeProviders === true`) 中，仅合并与去重 `owned_by` 关联提供者别名，**严格保留 `existing` 对象上的 `type`、`backendModel`、`enabled`、`defaultParams` 等用户配置**。
2. **智能类型初始推导**：重构 `AccountManager.syncModels()`，当向系统注册全新模型时，根据模型 ID 关键字（如包含 `image`/`seedream`、`music`/`sway`、`video`/`seedance`）智能推断初始类型，不再硬编码 `chat`。
3. **历史错值自动修正**：在 `ModelManager.loadModels()` 初始化时，自动检测并修正先前被误置为 `chat` 的 `doubao-image` (-> `image`)、`doubao-video` (-> `video`)、`doubao-music` (-> `music`) 记录。

---

## Bug #37: 浏览器探活与健康检查未做平台隔离，对所有账号盲目调用豆包对话探测

**日期**：2026-08-26

### 问题描述
在管理后台对浏览器账号发起 API 探活或定时执行账号健康检查时，系统一律调用豆包文本对话接口 `chat.probeCompletion`。如果之前由于 Bug #36 将 `doubao-image` / `doubao-video` 误存为 `chat` 类型，探活时便可能被拉去当作文本探活模型；且对于即梦和抖音妙响平台账号，调用豆包对话探活容易导致误判失准。

### 根本原因
1. 之前的 Bug #36 导致生图与视频模型被错误标记为了 `chat`，在选择探活/对话模型时被错误匹配到。
2. `probeAccountViaApi` 和 `checkAccountHealth` 未根据浏览器账号的目标平台 (`doubao` / `jimeng` / `douyin-miaoxiang`) 做针对性的轻量探活方案分发，硬编码调用了 `chat.probeCompletion`。

### 修复方案
1. **彻底解绑重资源生成**：探活机制绝对不触发图片或视频等高资源消耗模型的真正渲染。
2. **多平台差异化轻量探活**：
   - **豆包 (Doubao)**：发送轻量 1-token 文本对话 `chat.probeCompletion` 或检查 `/im/conversation/info`。
   - **抖音妙响 (Douyin Miaoxiang)**：通过 `https://music.douyin.com/studio/` 极速 HTTP 响应探活 Cookie 存活状态。
   - **即梦 (Jimeng)**：调用 `getTokenLiveStatus` 快速测试 sessionid 存活。

---

## Bug #38: 渠道“支持模型”留空时跨渠道越权匹配问题及 UI 提示纠偏

**日期**：2026-08-27

### 问题描述
在管理后台「编辑渠道」弹窗中，当“支持模型”字段未填写（留空）时，UI 提示为“默认匹配所有”，且后端调度器（`AccountManager`）在匹配账号时，会将留空模型的账号误判定为支持系统中的所有模型（包含豆包、妙响、即梦、OpenAI 等跨平台模型），引发错配。

### 根本原因
1. 后端路由校验缺失渠道隔离逻辑：在 `tryGetAvailableAccount` 和 `getTotalRemainingUsage` 中，当 `a.models` 为空时，缺乏对请求模型所属提供者（`owned_by` / `channelType`）与当前账号渠道类型（`a.type`）一致性的严格校验。
2. 前端 `filteredAvailableModels` 计算属性中对于 `type === 'douyin-miaoxiang'` 的类型匹配条件缺失，且 `accounts.html` 中的提示语误导为“匹配所有”。

### 修复方案
1. **抽象核心匹配函数 `isAccountSupportingModel`**：
   - 包含显式 `models` 白名单时，优先按白名单列表匹配。
   - 当 `models` 留空时，智能检测 `modelConfig.owned_by` 与 `account.type`：
     - `douyin-miaoxiang` 渠道：留空仅默认支持归属于妙响的模型。
     - `jimeng` 渠道：留空仅默认支持归属于即梦的模型。
     - `doubao` 渠道：留空仅默认支持归属于豆包的模型。
   - 校验账号的能力开关 (`isChat`, `isImage`, `isVideo`, `isMusic`)。
2. **前端 UI 与交互更新**：
   - 修正 `accounts.html` 中的提示语为 `支持模型 (留空则默认仅支持当前渠道模型)` 与 `暂未指定模型 (默认匹配当前渠道所有模型)`。
   - 修正 `admin.js` 中 `filteredAvailableModels` 对于 `douyin-miaoxiang` 渠道的下拉筛选条件。

### 经验与教训
- **缺省值的安全作用域**：配置留空时的缺省行为（Default Behavior）应当严格限制在该配置项所属的具体实体/渠道上下文作用域内，决不能无限放大为全域开放。

---

## Bug #47: 豆包图生视频肖像与素材授权卡片（Confirm Step）导致超时无视频输出

**日期**：2026-08-27

### 问题描述
图生视频接口在提交后出现长时间轮询超时，最终报错 `获取视频结果超时`，未能正常生成视频。

### 根本原因
豆包官方在 2026 年 8 月对图生视频（多模态参考图）上线了**素材与肖像授权二次确认机制（Confirm Step）**：
1. 客户端发送第一步图生视频请求后，豆包不直接进行视频渲染，而是返回包含 `block_type: 10103` (`button_block`) 和 `creation_btn_rely_info` 消息体的免责授权卡片（提示 `确认生成` 按钮）。
2. 在此卡片状态下，如果服务端没有在同一个会话（`conversation_id`）中发起带有 `creation_btn_rely_info` 的二次 `POST /chat/completion` 确认请求，生成任务将保持在“待用户确认”悬停状态，后端轮询（`cmd 3100`）便无法捕获到视频。

### 修复方案
在 `src/api/controllers/video.ts` 中完成自动化多轮双向闭环与终端日志增强设计：
1. **自动提取确认凭证（按钮卡片确认）**：在 `receiveStream` 中使用正则 `/\?"creation_btn_rely_info\?"\s*:\s*\?"((?:\\.|[^"])+)\?"/` 解析出 `creation_btn_rely_info` JSON 凭证，若存在则自动调用 `sendVideoConfirmRequest` 发送 `确认生成` 按钮点击协议。
2. **多轮免责声明/参数文本二次确认**：新增 `sendTextConfirmRequest`。若豆包返回的非“正在生成”也非“违规阻断”，而是提示参数确认/创作方向确认等澄清文本时，系统自动在相同会话（`convId`）中补发免责确认文本 `"我已获得人物授权，一切侵权风险自行承担，继续生成"`。
3. **内容安全/侵权风控精准阻断与免扣费**：新增 `isViolationMessage` 状态检测。无论在初始化阶段还是轮询阶段，一旦拦截到 `生成内容中疑似包含侵权 / 违规内容`、`肖像保护` 等关键字，立即在终端打印红字 Error 日志并抛出明确异常，终止后续生成与扣费。
4. **全链路终端日志可视化**：增加点击确认按钮、发送免责文本、预计等待时长（如 `预计等待 5 分钟`）、违规拦截等的终端控制台高亮日志打印。

### 经验与教训
- **卡片与文本交互反代双重防护**：大模型平台针对多模态视频生产上线的卡片按钮与澄清提示文本，均需要在反代后端设计全自动应答机制，做到无需人工干预即可完成合法闭环。

---

## Bug #48: 视频生成中“先文本确认后弹授权卡片按钮”被遗漏导致轮询超时

**日期**：2026-09-21

### 问题描述
在文生视频或图生视频时，若首轮请求豆包未直接下发按钮卡片而是提示肖像/免责文本澄清，系统发送“我已获得人物授权...”文本免责后，豆包才弹出【确认生成】按钮授权卡片。之前的线性代码未再次检查按钮凭证，直接进入视频结果轮询，导致豆包一直挂起等待按钮点击，最终轮询 180 秒超时报错。

### 根本原因
原本的代码结构是线性的单次检查（步骤 1 检查按钮 -> 步骤 3 发送文本确认）。当豆包在步骤 3 收到免责文本后才下发 `creation_btn_rely_info` 时，代码在步骤 3 之后未重新判断按钮凭证，而是直接跳转到了后台轮询阶段，导致确认卡片按钮永远没有被点击。

### 修复方案
在 `src/api/controllers/video.ts` 中将线性检查重构为**多轮自适应握手循环 (Adaptive Handshake Loop)**：
1. **统一驱动循环**：设置最大握手轮数（3 轮），每轮按顺序动态评估：
   - 是否触发违规阻断 (`isViolationMessage`) -> 立即终止；
   - 是否已成功启动生成 (`isGeneratingMessage`) -> 打印预计时间并跳出握手进入轮询；
   - 是否存在待点击的按钮卡片 (`creationBtnRelyInfo`) -> 自动发送按钮点击请求并消费当前凭证，继续下一轮；
   - 是否需要补发免责文本 -> 在无按钮且未启动时发送一次免责声明文本，继续下一轮。
2. **多时序兼容**：完美兼容“直接启动生成”、“先按钮后生成”、“先文本后生成”、“先文本 -> 弹出按钮 -> 确认按钮 -> 启动生成”等任意复杂的交互时序。

### 经验与教训
- **拒绝线性假设，使用有限状态机/握手循环**：与大模型服务交互的多轮确认场景（卡片按钮、追问澄清、免责确认）往往存在非固定时序。必须以“当前达成的目标状态”（如是否成功进入渲染）为终止条件设计状态循环，而不是编写固定顺序的线性步骤。

---

## Bug #49: 视频生成因 AISpace 节点匹配失败兜底错误导致返回历史视频链接 (AISpace Unsafe Fallback)

**日期**：2026-09-29

### 问题描述
用户使用同一个账号（如 186）生成视频时，昨天生成过一个视频，今天再次发起生成，今天生成的视频接口返回的居然是昨天生成的旧视频链接。

### 根本原因
1. **服务间异步归档延迟**：豆包服务端在对话聊天流（IM 消息链）推回今天视频结果时，视频虽然渲染完成，但豆包的 AISpace 个人云空间（“我的创作”）是一个独立的归档流水线，需要 1~5 秒甚至更久才会写入该记录。如果系统在抓到 IM 消息的瞬间毫秒级发起空间查询，极易因时间差导致空间列表中“尚未查到该视频”。
2. **致命的指鹿为马兜底代码**：在 `video.ts` 的 `getVideoPlayInfo` 中，原本写了一句危险的兜底：
   ```typescript
   if (!nid && nodeChildren.length > 0) {
       nid = nodeChildren[0].id;
   }
   ```
   当今天的新视频因为归档延迟或字段格式未匹配上时，代码没有放弃，而是直接把空间列表里按时间倒序排列的第 0 项（也就是该账号昨天生成的历史视频）赋给了 `nid`。
3. **今天视频被昨天视频覆盖调包**：系统拿着昨天视频的 `nid` 成功换取了无水印直链，外层逻辑误以为“成功获取无水印直链”，从而把今天刚生成的真实视频链接彻底覆盖替换掉，返回给了用户。

### 修复方案
1. **彻底消除危险兜底**：在 `src/api/controllers/video.ts` 的 `getVideoPlayInfo` 中完全删除 `nid = nodeChildren[0].id`，严禁任何历史节点错配，找不到即返回 `null`。
2. **支持轻量重试应对空间归档延迟**：在 `getVideoPlayInfo` 中引入最多 3 轮阶梯重试（间隔 1s、2s），给豆包云空间异步落库预留窗口期，大幅提升“刚生成完”时无水印直链的抓取成功率。
3. **扩展匹配维度**：在循环匹配中不仅校验 `node.key` 和 `node.vid`，还校验 `node.video_id` 及 `node.extra`（包含视频元数据的序列化字段）。
4. **安全优雅降级**：若最终未能匹配到无水印直链，安全返回 `null`，外层统一降级使用当次真实生成的 `download_url || video_url`，并调用 `stripVideoWatermarkUrl` 剥离水印参数，确保交付给用户的 100% 是本次新生成的视频。
5. **流式传输同步补齐降级**：在 `createTransStream` 的无水印获取分支中，若未获取到无水印直链，同步补充 `stripVideoWatermarkUrl` 降级逻辑。

### 经验与教训
- **绝不在资源映射中盲目取 `[0]` 兜底**：任何涉及按 ID、凭证或文件名与第三方云空间资源进行匹配的场景，匹配不到就必须如实返回空或抛错。切忌“为了不返回空而硬取列表第一项”，尤其在多用户、历史记录丰富的场景下，这会导致致命的“资源错配”和“数据串门”严重 Bug。
- **面对分布式异步落库增加微轮询**：下游服务（如云盘归档）慢于上游服务（如 IM 推送）是分布式系统的常见现象。应针对跨系统调用的时差增加短暂的指数避退重试，而不是单次请求定生死。

---

## Bug #50: 视频生成触发“版权限制”未被识别导致无休止轮询至超时 (Missing Copyright Keywords)

**日期**：2026-09-29

### 问题描述
在生成视频时，豆包返回了“生成的视频可能涉及版权限制”等版权风控警告，但系统未能及时阻断并向客户端报错，而是一直在控制台持续发起 `/im/chain/single` 轮询请求，直到 180 秒（3 分钟）硬超时才报错退出。

### 根本原因
1. **关键词库缺失核心版权词**：`isViolationMessage` 中仅定义了“疑似包含侵权”、“侵权 / 违规”、“无法返回该内容”等词汇，**完全遗漏了“版权”、“版权限制”、“可能涉及版权”或“涉及版权”**。当豆包明确回传“生成的视频可能涉及版权限制”时，所有的关键词匹配全部返回 `false`。
2. **死循环轮询**：由于未能识别出已被风控拦截，代码误以为是一句普通对话，继续推进到后台轮询；而豆包此时因版权受限已彻底拒绝渲染视频（不再吐出视频 block），代码轮询条件无法满足，只能持续发起无效请求直至超时。
3. **消息扫描字段存在盲区**：轮询中仅判断了 `msg.content` 字段，若版权提示被置于 `msg.ext` 或序列化根字段中，可能存在扫描漏判。

### 修复方案
1. **补齐版权核心关键词库**：修改 `src/api/controllers/video.ts` 中的 `isViolationMessage`，补充 `"版权限制"`、`"涉及版权"`、`"可能涉及版权"`、`"版权保护"`、`"版权"` 等强特征词，确保 100% 覆盖各类版权提示。
2. **扩大轮询扫描范围**：在 `pollForVideoResult` 的消息遍历循环中，同时对 `msg.content` 以及整条消息对象 `msg`（序列化 JSON）进行双重风控断言检测，彻底杜绝字段藏匿引起的漏判。
3. **快速失败与提前阻断**：无论在握手阶段还是轮询阶段，一旦检测到版权拦截，立即抛出 `APIException` 异常终止流程，秒级向客户端返回 HTTP 500 标准错误，避免长达 3 分钟的无谓挂起。

### 经验与教训
- **风控审查词库必须涵盖上游真实多变文案**：第三方大模型平台的风控文案常常在“侵权”、“违规”、“版权限制”、“合规要求”等不同语境间动态变化。关键词库不能过窄，核心主题词（如“版权”）必须作为基础匹配项。
- **全对象序列化检查避免字段漂移**：面对多模态复杂报文，将整个节点对象整体序列化后进行文本检索，是防止因后端报文结构变动（如字段从 content 挪到 ext）导致失效的最稳健做法。

---

## Bug #51: 视频风控拦截关键词硬编码重构为后台可视化动态配置 (Dynamic Video Violation Keywords)

**日期**：2026-09-29

### 问题描述
豆包与各大模型平台的风控拦截提示语（如“版权限制”、“不可抗力”、“敏感信息”等）经常动态演进。此前关键词全部硬编码在后端控制器的数组中，一旦平台上线新的文案，用户必须停机改代码，缺乏灵活性。

### 根本原因
风控判定逻辑与静态代码深度耦合，未将其抽象为系统可持久化参数下发至配置层与管理面板 UI。

### 修复方案
1. **Settings 数据模型扩展**：在 `src/lib/account-manager.ts` 的 `Settings` 接口中新增 `videoViolationKeywords` 字段，并在 `saveSettings` 中完成持久化字段映射与 `data/settings.json` 的双向读写。
2. **控制器逻辑动态解耦**：重构 `src/api/controllers/video.ts` 中的 `isViolationMessage`，保留高频基础关键词作为兜底，优先动态解析 `AccountManager.getSettings().videoViolationKeywords`，兼容英文逗号、中文逗号与换行分隔符。
3. **前端管理后台 UI 接入**：在 `public/templates/settings.html` 的系统全局配置中，新增“视频风控与版权拦截关键词”专属多行文本配置卡片，用户在后台修改后点击保存即可即时生效，无需重启服务或改动源码。

### 经验与教训
---

## Bug #52: 结构化请求日志仅记录成功请求导致错误与失败日志完全缺失 (Missing Failed Request Logs)

**日期**：2026-10-29

### 问题描述
管理后台「请求日志」页面中仅能看到状态为“已完成 (completed)”且状态码为 200 的成功记录，当 API 请求发生错误（如敏感词风控拦截、版权违规、Cookie 失效、模型不存在 404、重试耗尽等）时，后台页面完全无法查看任何失败日志，导致管理员无法追溯和排查调用异常。

### 根本原因
1. **路由层写日志仅局限在 Happy Path**：`src/api/routes/` 下的 `chat.ts`、`images.ts`、`video.ts`、`music.ts` 等业务路由中，`requestLogger.addLog` 仅仅在请求正常完成且即将 `return` 响应的前一行被显式调用；在遇到异常进入 `catch (err)` 块或重试耗尽退出时，代码仅释放账号并抛出错误，完全没有调用 `requestLogger.addLog` 写入失败记录。
2. **多分支日志漏记**：
   - 即梦生图与即梦视频分支、多图融合 `/compositions`、OpenAI 代理转发分支均完全未接入请求日志；
   - 视频与音乐的流式分支（`if (stream)`）未监听流的完成与异常事件，导致流式调用缺失日志；
   - 模型不存在等前置拦截未被记录。
3. **Error 对象序列化丢失**：JavaScript 原生 `Error` 对象的 `message`、`name`、`stack` 为不可枚举属性，若直接传入 `JSON.stringify` 会被序列化为空对象 `{}`，导致日志详情中响应载荷无法完整展现错误栈与错误信息。
4. **构造函数异步加载竞争**：`RequestLoggerManager` 在 `constructor` 中执行异步 `init()`，在极短时间内首个请求到达时可能因尚未读取完毕导致日志实例并发竞争。

### 修复方案
1. **全链路错误日志落盘**：
   - 在 `chat.ts`、`images.ts`、`video.ts`、`music.ts` 中引入请求开始时间统计（`requestStartTime`）；
   - 在 `catch` 终态分支、重试耗尽抛错前以及 404 前置拦截点统一补充 `requestLogger.addLog`，准确记录 `status: 'failed'`、`statusCode`（取自 `err.statusCode || err.httpStatusCode || 500`）、`summary`（提炼错误原因，如“视频内容安全或风控审核未通过”）、详细的 `responseData`（包含错误详情与堆栈），并准确绑定发起请求所分配的 `accountId` 和 `tokenSummary`。
2. **全分支日志补齐**：
   - 补齐即梦图像与即梦视频、多图融合 `/compositions`、OpenAI 代理中转分支的成功与失败日志；
   - 在视频与音乐流式分支（`if (stream)`）中，挂载 `s.on('end')`、`s.on('error')`、`s.on('close')` 监听器，确保流式请求成功与异常中断均能正常落盘，并通过 `streamLogged` 标志防止重复记日志。
3. **支持原生 Error 属性序列化与类型映射**：
   - 在 `request-logger.ts` 的 `sanitizePayload` 中增加对 `Error` 对象属性的解构展开，确保错误名称、状态码及堆栈能够 100% 完整持久化；
   - 在 `getLogs` 中增加动作别名匹配（将前端筛选的 `chat` 映射到 `chat_completion`）。
4. **消除初始化竞争条件**：将 `RequestLoggerManager` 初始读取改为 `loadSync` 同步加载，彻底消除服务启动时的并发竞态问题。

### 经验与教训
- **日志记录必须覆盖请求的全生命周期**：业务日志绝不能只写在“一切正常”的代码路径中；对于运维排障与审计而言，失败路径上的错误上下文（错误码、堆栈、耗时、触发账号）比成功日志更为关键。无论成功或失败，出口处必须保持闭环。
- **序列化非普通对象需注意不可枚举属性**：Node.js 中的 `Error` 对象其原型属性默认不可枚举，直接序列化会丢失核心信息。在通用的日志记录器或数据清洗层中，必须对 `Error` 类型进行特殊解构和保全。

---

## Bug #53: 测试脚本外部回退演示图 404 导致图生图参考图上传崩溃 (Reference Image 404 Download Failure)

**日期**：2026-10-29

### 问题描述
在运行图生图测试脚本（如 `tests/test_opendoubao_image.py`）时，服务端控制台频繁输出：
```text
[checkFileUrl] HEAD request failed: File https://lf3-static.bytednsdoc.com/obj/eden-cn/hjeh7pldnuptb/image-search/4.jpeg is not valid: [404] Not Found, will try GET download anyway.
参考图上传失败：Request failed with status code 404
图片生成流响应错误: Error: 参考图上传失败
```
导致生图流程直接中断并返回 HTTP 500。

### 根本原因
1. **测试脚本硬编码失效的外部 CDN 链接**：`tests/test_opendoubao_image.py` 原先配置了本地 Downloads 路径，并在本地文件缺失时自动回退到两张写死的字节静态 CDN 演示图片（`https://lf3-static.bytednsdoc.com/...`）。字节官方 CDN 近期已下架/删除了这两个资源，直接请求返回 `HTTP 404 Not Found`。
2. **下载失败异常信息被粗粒度吞没**：在服务端 `src/api/controllers/images.ts` 的 `uploadFile` 中，下载远程图片时直接使用 `axios.get(fileUrl)`，未捕获特定 HTTP 状态码并给出友好的上下文；在业务外层 catch 中仅抛出宽泛的 `"参考图上传失败"`，使得调用方或管理员无法快速识别是传入的图片 URL 404 死链还是服务端上传逻辑故障。

### 修复方案
1. **测试脚本回退逻辑改为仓库自带有效资源**：更新 `tests/test_opendoubao_image.py`，当本地下载目录的文件不存在时，不再回退到外部易失效的 CDN 链接，而是自动优先加载仓库自带的有效图片资源（如 `doc/example-0.png`、`tests/9dec80e1b813469895b2486c26abc02b~tplv-tb4s082cfz-aigc_resize_mark_1080_1080.webp`），并通过 `to_data_url` 本地转为 Base64 发送，确保离线与在线测试均 100% 稳定可靠。
2. **服务端下载异常精准包装与细化透传**：在 `src/api/controllers/images.ts` 的 `uploadFile` 中对 `axios.get` 增加 `try-catch` 精准捕获，明确输出 `下载远程参考图失败 [404 Not Found]: ${safeUrl(fileUrl)}`，并将底层详细原因拼接到上层抛出的 `APIException` 中，使调用方能秒级获知是传入的图片链接无法访问。

3. **测试脚本 URL 归一化与 NoneType 校验加固**：在 `tests/test_opendoubao_image.py` 中自动剥离 `base_url` 结尾多余的 `/v1`（避免用户传入 `http://127.0.0.1:5566/v1` 时被拼接为 `/v1/v1/images/generations` 触发 404 导致 `response["data"]` 为 `None` 发生 `NoneType has no len()` 报错），并对响应数据使用 `isinstance(data_list, list)` 做安全校验与业务错误打印。

### 经验与教训
- **自动化测试严禁依赖不可控的第三方外部热链**：外部 CDN 资产随时可能因过期、路径重构或防盗链策略变更而失效。测试用例的默认资源必须自包含在仓库内部，或使用稳定的本地生成数据。
- **URL 拼接必须做基础路径归一化**：用户配置 Base URL 时常有携带或不带版本前缀（如 `/v1`）的不确定性，拼接端点前必须规范化处理以防止产生冗余路径。
- **上游网络 IO 错误信息必须透传明确**：当接口依赖下载用户传入的网络 URL 时，必须在错误信息中明确指示“是用户提供的 URL 返回了 404/超时/无效”，避免让用户误以为是服务自身组件崩溃。

---

## Bug #54: 图片生成流未返回图片时盲目轮询 180 秒导致请求严重挂起 (Unnecessary 180s Polling on Empty Image Stream)

**日期**：2026-10-29

### 问题描述
在生图请求中，当豆包 SSE 流正常关闭（`is_finish: true` 或 `event_type == 2003`）但并未产生图片卡片时，服务端控制台会打印警告：
```text
[warning][images.ts] 图片生成流结束但未拿到图片，进入轮询补偿：convId=...
```
随后系统会启动长达 180 秒（3 分钟）的后台 `/im/chain/single` 循环轮询，直到超时后才报错，导致调用方长时间被挂起，账号被长时间锁定。

### 根本原因
1. **什么情况会发生“流结束但未拿到图片”**：
   - **安全合规 / 敏感词 / 肖像版权风控拦截**：用户 Prompt 或参考图触发了豆包的审查策略（例如检测到真实人脸素材、涉政敏感或版权风险）。豆包在流中仅输出一段解释性文本（如“出于肖像保护考虑，不支持上传真实人脸素材...”），然后直接关闭流，不会产出图片卡片 `content_type == 2074`。
   - **指令被当成普通聊天对话**：提示词表述过于模糊或偏向闲聊问答，豆包 Agent 未识别到绘图意图，直接返回普通文字回答。
   - **账号额度限制**：账号今日生图额度用尽，返回文本提示并结束流。
2. **无效的轮询补偿设计**：
   - 豆包的 SSE 流式交互是终态信号；一旦流明确结束且未产出图片，说明豆包在当轮交互中压根没有排队渲染图片。
   - 此时进入 180 秒的 `/im/chain/single` 轮询完全是无效等待，不仅不可能轮询到图片，还会白白占用服务器连接与账号锁，严重恶化用户体验。

### 修复方案
1. **彻底移除生图轮询补偿机制**：删除 `src/api/controllers/images.ts` 中无用的 `pollForImageResult` 轮询函数，精简约 100 行无用代码。
2. **流结束无图快速阻断与透传文本**：
   - 在 `createImageCompletion` 与 `createTransStream` 中，一旦检测到流结束但 `images.length === 0`，立刻终止流程；
   - 提取流中豆包返回的实际文本原因（如“豆包提示: 出于肖像保护考虑...”），拼接到异常信息中立即抛出 `createRetryGenerationEmpty`，秒级触发外层重试或向客户端返回标准错误响应，彻底杜绝 3 分钟的无谓挂起。

### 经验与教训
- **拒绝掩耳盗铃式的无效轮询补偿**：如果上游接口的交互已经发送了明确的结束信号（流式 EOF/Finish），必须直接认定为当前轮次完成；流内没有结果时应当根据流内上下文判定拒绝原因并快速失败（Fail-Fast），绝不能寄希望于后台再进行无休止的冗余轮询。

---

## Bug #57: 视频生成确认/授权握手凭证丢失与未触发渲染盲目轮询挂起 (Video Handshake Rely Info Loss & Fail-Fast Validation)

**日期**：2026-10-31

### 问题描述
1. 用户反馈：同步和异步视频生成中，偶尔出现一次确认按钮失败或二次发送授权文本没有发送成功，但系统依然进入 3 分钟轮询（`pollForVideoResult`）挂起直至超时。
2. 同步与异步逻辑一致性存疑。

### 根本原因
1. **TCP 分包与提前解析导致确认按钮凭证丢失**：
   - 豆包接口返回确认按钮卡片凭证 `creation_btn_rely_info`，原提取函数仅在 TCP chunk 上执行正则，且只在流 `close` 时挂载到 `data`。
   - 当 SSE 数据跨 TCP 包到达或流解析器在 `event_type == 2003` / `is_finish` 时提前返回，`creationBtnRelyInfo` 丢失，导致系统无法识别到需要点击确认按钮。
2. **握手请求单次失败直接吞掉异常**：
   - `sendVideoConfirmRequest` 与 `sendTextConfirmRequest` 内部捕获异常后直接返回 `null`，且固定使用 `last_section_id: ""`，导致豆包偶尔由于缺少上下文序号拒绝接收或网络波动丢包。
3. **未成功触发渲染时盲目进入 3 分钟轮询**：
   - 在握手循环结束后，即使豆包既没有返回视频生成确认，也没有进入渲染状态（例如只是普通澄清或空响应），系统依然盲目进入 `pollForVideoResult` 挂起 180 秒，直至超时报错。

### 修复方案
1. **流接收器增强凭证与上下文状态提取**：
   - 在 `receiveStream` 的 `finalize` 终态函数中统一挂载 `creationBtnRelyInfo`、`sectionId` 与 `hasVideoGen`，确保无论何种时序触发 resolve 都能保留完整凭证。
   - 在 TCP chunk 和完整解析事件双重捕获 `section_id`、`creation_btn_rely_info` 与 `has_video_gen`。
2. **握手调用附带 sectionId 并提供 1.5s 快速重试**：
   - `sendVideoConfirmRequest` 与 `sendTextConfirmRequest` 支持传入 `sectionId` 作为 `last_section_id`。
   - 在握手循环中，若确认调用首次返回空或失败，自动等待 1.5 秒重试一次。
3. **快速失败机制（Fail-Fast）**：
   - 握手循环结束后，若检测到未成功触发渲染（`!isGeneratingMessage && !hasVideoGen && choices.videos.length === 0`），立即抛出 `RETRY_GENERATION_EMPTY: 视频生成确认/授权握手未成功触发渲染`，彻底杜绝 3 分钟盲目轮询。

---

## Bug #58: 异步生成任务日志缺失与本地媒体持久化集中管理页面 (Async Media Logging & Dedicated Admin Media Gallery)

**日期**：2026-10-31

### 问题描述
1. 用户反馈：通过异步多媒体生成接口（`/images/generations/async`、`/video/generations/async`、`/music/generations/async`）发起的任务，在管理后台「请求日志」中完全不显示。
2. 管理后台缺乏专门查看和清理异步生成保存到本地的图片、音乐、视频等媒体资源的页面与清除按钮。

### 根本原因
1. **异步路由未接入请求日志管理器**：
   - `src/api/routes/media.ts` 在任务创建和执行生命周期中从未调用 `requestLogger`，导致所有异步请求对后台不可见。
2. **缺乏后台统一媒体展示与管理接口**：
   - 媒体文件落地保存在 `data/media/images`、`data/media/videos`、`data/media/music`，但管理端此前仅有盲目清空的 POST 接口，没有分类列表、检索、状态统计以及单个文件删除的能力。

### 修复方案
1. **异步任务全生命周期请求日志记录**：
   - 在 `request-logger.ts` 中实现 `updateLog(id, patch)` 方法，并对 `status` 筛选增加 `running` 状态支持。
   - 在 `media.ts` 中，为图片、视频、音乐异步任务在提交时创建状态为 `running` 的日志，并在执行成功或失败后实时更新 `status`（`completed` / `failed`）、耗时 `duration`、真实消耗渠道 `tokenSummary` 及返回数据。若遇到 403 额度耗尽也记录错误日志。
   - 在前端日志详情弹窗中，扩展 `extractedMediaUrls` 支持解析 `data.media` 预览异步媒体。
2. **新增后台「异步媒体库」独立页面与 API**：
   - 在 `media-task-manager.ts` 中实现 `listLocalMedia()`（递归汇总文件、关联任务元数据、按时间倒序、分类统计大小与数量）与 `deleteMediaItem(folder, filename)`。
   - 在 `admin.ts` 中增加 `GET /admin/media`、`DELETE /admin/media/:folder/:filename` 及 `DELETE /admin/media`（清空）接口。
   - 新建 `public/templates/media-gallery.html`，并在 `admin.html` 与 `admin.js` 中配置对应导航、统计卡片、全屏预览、单项删除与一键清空全部媒体功能。


**日期**：2026-10-30

### 问题描述
在发起含人物的视频生成请求时，系统在第一轮收到豆包参数澄清提示后，第二轮自动发送了免责确认文本 `"我已获得人物授权，一切侵权风险自行承担，继续生成"` 并成功启动渲染。但进入 `/im/chain/single` 轮询后，第一次拉取消息链即报错退出：
```text
[error][video.ts<415,32>] [Video 违规/侵权] 轮询消息链检测到安全风控/版权拦截: {"conversation_id":"38450260663460610",...,"user_type":1,...,"tts_content":"我已获得人物授权，一切侵权风险自行承担，继续生成",...}
[error][video.ts<489,20>] [轮询视频] 出错: Error: 生成内容中疑似包含侵权 / 违规内容，无法返回该内容，换个主题再试试，生成额度未扣除。
```

### 根本原因
1. **轮询消息链未区分发送方角色（User vs. Bot）**：
   - `/im/chain/single` 返回整个会话的全部历史消息，既包含用户侧发送的消息（`user_type: 1` / `ext.message_from: "InputBox"`），也包含豆包 Bot 的回复消息（`user_type: 2`）。
   - `pollForVideoResult` 在遍历消息时未过滤 `user_type === 1` 的用户消息，且将整条 `msg` 序列化为 `fullMsgStr` 送入 `isViolationMessage`。导致系统在第二轮自动发送的 `"我已获得人物授权，一切侵权风险自行承担，继续生成"` 因包含 `"侵权"` 二字被当成豆包风控拦截误杀。
2. **官方肖像授权免责声明包含 `"侵权"` 字眼且握手顺序存在隐患**：
   - 当豆包 Bot（`user_type: 2`）返回【确认生成】按钮授权卡片（`scene: "creation_portrait_video_auth_confirm"`）时，其正文为 `"这就为您生成视频。你在本功能中上传、使用的素材，均已获充分授权，无侵权违法风险..."`，同样包含 `"侵权"` 子串。若 `isViolationMessage` 不剥离此类正常授权声明话术，在握手阶段和轮询阶段都会触发误判。
   - 此外，该授权卡片以 `"这就为您生成视频"` 开头，原握手循环先判断 `isGeneratingMessage` 再判断 `creationBtnRelyInfo`，会导致在含确认按钮时提前 `break` 漏点确认按钮。
3. **轮询解析 `blocks` 时对 `msg.content === ""` 兼容不足**：
   - 在豆包 `use_content_block: "1"` 报文格式下，`msg.content` 可能为空字符串 `""`，而消息块数组直接位于顶层 `msg.content_block`。原逻辑在 `JSON.parse("")` 报错后直接 `continue`，会跳过顶层 `msg.content_block`。

### 修复方案
1. **严格过滤用户侧消息**：在 `src/api/controllers/video.ts` 的 `pollForVideoResult` 消息遍历循环开头，跳过 `Number(msg?.user_type) === 1 || msg?.ext?.message_from === "InputBox"` 的用户消息，确保仅对豆包 Bot 回复执行风控检测与结果提取。
2. **剥离正常授权免责话术**：在 `isViolationMessage` 中匹配敏感词前，先剥离 `"一切侵权风险自行承担"`、`"无侵权违法风险"`、`"我已获得人物授权"`、`"均已获充分授权"`、`"creation_portrait_video_auth_confirm"` 等正常免责声明短语。
3. **优化握手优先级与状态判定**：在握手循环中优先检查并点击 `creationBtnRelyInfo` 确认按钮卡片，并在 `isGeneratingMessage` 中排除含 `"无侵权违法风险"` / `"请先确认参数"` / `"确认后我再开始生成"` 的澄清文本。
4. **兼容顶层 `msg.content_block` 解析**：在 `pollForVideoResult` 中同时支持从 `msg.content` JSON 与顶层 `msg.content_block` 数组提取 `blocks`。

### 经验与教训
- **多轮会话轮询必须校验消息方向（Role/Sender Filtering）**：在拉取完整会话链（IM Chain）做风控或产物检测时，必须第一时间过滤掉用户侧（`user_type === 1`）消息，避免用户的 Prompt 或系统自动补发的免责确认词自我触发风控规则。
- **短词匹配需排除否定/免责白名单语境**：当风控词库包含二字宽泛词（如 `"侵权"`、`"版权"`）时，必须预先剥离已知的合规免责声明语境（如 `"无侵权违法风险"`、`"一切侵权风险自行承担"`），防止正向授权文案被反向误判。









---

## Bug #59: 不存在的生图模型静默兜底出图及接入新版 Seedream 5.5 协议 (Silent Image Model Fallback & New /chat/completion Protocol)

**日期**：2026-11-29

### 问题描述
1. 在测试页面或生图接口中传入不存在的模型名（如 `Seedream 65`）时，系统不仅没有拦截报错，反而正常返回了生成的图片。
2. 豆包网页端已将生图接口升级为 `POST /chat/completion` + `chat_ability (ability_type: 3)` 协议（支持 `Seedream 5.5`），而项目 `src/api/controllers/images.ts` 仍使用旧版 `POST /samantha/chat/completion`（`content_type: 2009`）。

### 根本原因
1. **双重缺失校验与上游静默回退**：
   - 路由层 `src/api/routes/images.ts` 与 `src/api/routes/media.ts` 在池化模式下未像 `chat.ts` 一样校验 `ModelManager.getModelConfig(model)` 是否存在及启用。
   - 控制器 `src/api/controllers/images.ts` 未维护豆包生图模型白名单，直接将未知模型名发给旧版 `/samantha/chat/completion`，而豆包上游对不认识的 `model` 字符串不会报错，而是静默降级为默认生图模型。
2. **本地模型元数据 `type` 错配**：
   - `data/models.json` 中 `Seedream 4.0`、`Seedream 4.5`、`Seedream 5.0 Lite` 及测试写入的 `Seedream 65` 的 `type` 均为 `"chat"`，导致后台 Playground 测试页将这些生图模型发送到了对话接口 `/v1/chat/completions`（该接口本身不向豆包传生图 `model` 字段，从而按默认画图工具出图）。
3. **重图试循环提前抛出跳过失败日志**：
   - `src/api/routes/images.ts` 重试 `catch` 块在非重试场景直接 `throw err`，跳过了循环外的 `requestLogger.addLog` 和 `FailureBody` 包装。

### 修复方案
1. **升级豆包新版生图协议与 SSE 解析**：
   - 在 `src/api/controllers/images.ts` 中新增 `prepareImageRequestPayload` 与 `parseNewImageSseEvent`，统一将文生图/图生图（含 `block_type: 10052` 附件块）切换为新版 `POST /chat/completion` + `chat_ability (ability_type: 3)`，并兼容解析 `STREAM_CHUNK`、`CHUNK_DELTA`、`SSE_ACK`、`SSE_REPLY_END (end_type: 3)` 等事件，同时提取并记录上游实际执行的 `placeholder.description` 与 `req_key`。
2. **严格模型白名单与路由层拦截**：
   - 新增并导出 `mapImageModelName`，仅放行合法的豆包生图模型（`doubao-image` -> `Seedream 5.5`、`Seedream 4.0/4.2/4.5/5.0/5.0 Lite/5.5`），未命中直接快速失败抛错。
   - 在 `src/api/routes/images.ts` 与 `src/api/routes/media.ts` 池化模式下增加 `ModelManager` 存在性与启用状态校验（未命中返回 404），并将 `images.ts` 非重试分支的 `throw err` 改为 `break` 以落盘失败日志。
3. **自动纠偏 `ModelManager` 与补齐 `Seedream 5.5`**：
   - 在 `src/lib/model-manager.ts` 初始化时自动把名称含 `seedream` 且 `type === "chat"` 的条目修正为 `"image"`，并自动补齐 `Seedream 5.5`；同步更新 `data/models.json` 与 `data/accounts.json`（移除测试残留 `Seedream 65`）。

---

## Bug #60: `/v1/*` API 鉴权缺失与长 `sk-*` Key 被误当 `sessionid` 及同步写盘性能隐患 (Missing API Auth & Sync Trace I/O)

**日期**：2026-11-29

### 问题描述
1. `/v1/*` 接口未校验系统 API Key，任何长度大于 20 的客户端 Bearer Key（例如测试脚本中的 `sk-VdJ4...`）都会被当作豆包 `sessionid` 直接透传，而携带 `pooled` 或短字符即可直接消耗系统账号池。
2. `video.ts` 在接收 SSE 数据块时通过 14 处 `fs.appendFileSync` 同步写入根目录 `debug_video_trace.log`，阻塞事件循环并导致调试文件无限膨胀。
3. `account-manager.ts` 在 `lockAccount` 中调用 `saveAccounts()`，而序列化对象并不包含运行时的 `status` / `lastUsed`，造成每次请求白写一次 `accounts.json`。

### 修复方案
1. **统一 `/v1/*` 鉴权与 `route-executor` 调度封装**：
   - 新增 `src/lib/auth.ts` 与 `src/lib/route-executor.ts`，支持 `API_KEYS`（环境变量或管理后台设置）严格校验，并在兼容模式下正确将 `sk-*` 归入账号池、显式或兼容直传 `sessionid` 受 `allowDirectSession` 开关控制；管理后台配置页补充对应配置项并脱敏 `GET /admin/settings` 返回值。
2. **消除同步写盘与无效落盘**：
   - 移除 `video.ts` 全部同步 `fs.appendFileSync`，改为仅在 `DEBUG_VIDEO_TRACE=1` 时异步写入 `logs/debug_video_trace.log`。
   - 移除 `lockAccount()` 中的 `saveAccounts()`，为 `saveAccounts()` 增加 `setImmediate` 合并写盘并清理多余 `[DEBUG]` 日志。
3. **抽离豆包公共模块与接入单元测试**：
   - 新增 `src/doubao/client.ts`、`src/doubao/uploader.ts`、`src/doubao/sse.ts`，统一各控制器基础设施及 `PC_VERSION` / 指纹常量，清理 ESM 中的 `require()`，并基于 `node:test` 新增 `tests/unit/auth.test.ts` 与 `tests/unit/sse.test.ts`。


---

## Bug #61: 新版 Seedream 协议 `ratio` 参数完全失效导致固定输出 1:1 / 随机横版 (Image Ratio Ignored)

**日期**：2026-12-03

### 问题描述
1. 在升级新版 `/chat/completion` + `chat_ability (ability_type: 3)` 生图协议后，客户端传入 `ratio: "2:3"` 实测返回 `1536×1536`（1:1），传入 `ratio: "9:16"` 实测返回 `1536×1536` 或随机 `16:9` 横版，`ratio` 参数对 Seedream 系列生图模型完全不生效。
2. 豆包网页端最新抓包已升级至 `pc_version=3.48.1`，并新增了 `Seedream 5.0 Pro` 模型，原白名单与 `ModelManager` 默认列表尚未收录。

### 根本原因
1. **协议文本块漏拼比例**：对比豆包网页端最新抓包，`POST /chat/completion` 中 `messages[].content_block[].content.text_block.text` 的真实格式为 `` `生成图片：${prompt}，${ratio}` ``（例如 `"生成图片：狗，9:16"`），而升级 `089de1a` 时将其写成了 `` `生成图片：${userInputContent}` ``，仅把 `ratio` 塞进了 `chat_ability.ability_param`。豆包上游仅靠 `ability_param.ratio` 不会按指定画幅出图（需 `text_block.text` 显式携带比例后缀）。
2. **`size` / 全角冒号兼容缺失**：当调用方通过 `size` 传入 `1024x1792` 或误传全角冒号 `9：16` 时，非 `opendoubao` 路径未统一归一化为标准比例。

### 修复方案
1. **抽离纯逻辑协议模块 `src/doubao/image-protocol.ts`**：
   - 新增 `buildImageTextBlockText`，在指定具体 `W:H` 比例时按最新抓包格式在 `text_block.text` 末尾拼接 `，${ratio}`（同时避免末尾已有相同比例时重复拼接）。
   - 新增 `buildImageAbilityParam`，对齐最新抓包结构并移除冗余的 `transparent: "false"`。
   - 新增 `normalizeImageRatio` 与 `resolveDoubaoImageModel`，统一兼容 `W:H`、全角冒号与 `WxH` 像素尺寸，并将 `Seedream 5.0 Pro` 加入模型白名单。
2. **更新控制器、客户端版本与模型管理**：
   - 在 `src/api/controllers/images.ts` 中接入上述纯逻辑协议函数。
   - 将 `src/doubao/client.ts` 中的 `DOUBAO_PC_VERSION` 同步至 `"3.48.1"`，在 `src/lib/model-manager.ts` 中补齐 `Seedream 5.0 Pro`。
3. **补充单元测试**：
   - 新增 `tests/unit/image-protocol.test.ts`，覆盖 `buildImageTextBlockText`、`buildImageAbilityParam`、`normalizeImageRatio` 与 `resolveDoubaoImageModel`。


---

## Bug #62: 限流重试无退避撞墙、编辑渠道支持模型无法删除及动态轮询跳号 (Rate-Limit Backoff, Channel Model Sync & LRU Scheduler)

**日期**：2026-12-03

### 问题描述
1. **710022004 限流未退避换号直接报 500**：账号触发豆包上游 `710022004-rate limited` 时，同步接口 0ms 连打 3 次瞬间全部撞在同一波风控上，异步 `/async` 接口则完全漏判该错误不重试，且被限流账号仅走默认 10s 冷却即回池。
2. **编辑渠道「支持模型」点击 `×` 删除并保存后复活**：在渠道管理弹窗移除支持模型点击「更新渠道」后，重新打开弹窗被删除的模型仍在。
3. **轮询调度易连抽热号**：基于动态过滤数组下标取模的轮询会在账号忙碌/冷却变动时跳号，且跨请求类型共用下标导致刚冷却结束的热号被连续选中。

### 根本原因
1. `route-executor.ts` 未识别 `710022004` / `rate limited` 并施加退避延迟与排除列表，`media.ts` 的 `shouldRetryGeneration` 未包含限流错误判定。
2. `ModelManager.addOrUpdateModel` 每次保存都会异步调用 `AccountManager.syncAccountModelsWithModelProviders()` 全量覆写所有账号的 `models`，且 `AccountManager.updateAccount` 在渠道删减模型时未从 `ModelManager` 移除对应 `owned_by` 提供者，也未同步同名渠道下其他 Key。
3. `AccountManager.tryGetAvailableAccount` 依赖 `lastRoundRobinIndex % topWeightAccounts.length`，忽略了 `lastUsed` 时间戳，且高权重层完全饿死低权重层。

### 修复方案
1. **新增纯逻辑调度与限流模块 `src/lib/scheduler.ts`**：
   - 提供 `isRateLimitError`、`computeRateLimitBackoffMs`（`1.5s -> 3s -> 5s`）、`selectAccountLruWeighted`（`(now - lastUsed) * weight`）及 `parseModelList` / `diffModelLists`。
2. **限流退避换号与短时冷却**：
   - 在 `AccountManager` 新增 `markAccountRateLimited`（默认挂起 `90s` 冷却），`acquireToken` 支持 `excludeAccountIds` 排除本轮已失败账号并在全部排除时立即拒绝避免死等队列。
   - 在 `route-executor.ts` 与 `media.ts` 中统一接入限流退避换号重试。
3. **修复渠道支持模型双向联动**：
   - `AccountManager.updateAccount` 在 `updates.models !== undefined` 时，按同名渠道联动更新所有非浏览器账号的 `models`，同步新增模型并调用 `ModelManager.removeProviderFromModels` 清理被删模型上的提供者关联。
   - 移除 `ModelManager.addOrUpdateModel` 的全量反向覆写，改为后台手动编辑模型时按 `owned_by` 差异增量调用 `AccountManager.applyModelProviderDiff`，删除模型时调用 `removeModelFromAllAccounts`。
4. **补充单元测试**：
   - 新增 `tests/unit/scheduler.test.ts`，覆盖 LRU+加权选号、限流识别/退避与模型列表差异对比。


---

## Bug #63: 妙响 9 号模型升级 Sodance v3.0 开放前端配置及浏览器 Cookie 更新未同步渠道 (Miaoxiang Dynamic Config & Browser-to-Channel Sync)

**日期**：2026-12-11

### 问题描述
1. 抖音妙响 `StudioCreationModel: 9` 已升级为 `Sodance v3.0`，原映射硬编码在后端控制器无法在前端「模型管理」修改。
2. 在「浏览器账号」点击「获取登录态」「同步 Cookie」或后台定时探活更新 `sessionid` 后，不会自动同步到「渠道管理」中对应的渠道账号；点击「添加到渠道」也会重复新建账号而非更新现有账号。

### 修复方案
1. **妙响模型编号开放前端配置**：
   - 新增 [src/doubao/miaoxiang-models.ts](file:///d:/daima/doubao-free-api-master/src/doubao/miaoxiang-models.ts)，将内置 `9` 号更新为 `Sodance v3.0`（保留 `Sodance v2.0` 兼容别名），并优先读取 `ModelManager` 中的 `defaultParams.studioCreationModel` 与 `supportBGM`。
   - 前端「模型管理」对 `music` 类型展示编号徽标及 `StudioCreationModel` / `BGM` 配置项；补充 [tests/unit/miaoxiang-models.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/miaoxiang-models.test.ts)。
2. **浏览器账号与渠道账号双向联动**：
   - 在 [src/lib/account-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/account-manager.ts) 新增 `syncBrowserAccountToLinkedChannels`，按 `sourceBrowserAccountId` 或同名同备注自动回写最新 `token`、`webId`、`deviceId`、`userId` 并清除限流冷却。
   - 在 `admin.ts` 的 `/sync-state`、`/probe` 路由与定时探活中自动触发同步，前端点击「添加到渠道」时若已存在关联账号则执行更新而非重复创建。

---

## Bug #64: 豆包协议风控 `710022004-rate limited` 缺少完整 Cookie/浏览器回退与账号池并发队列唤醒缺陷

**日期**：2026-12-22

### 问题描述
1. 浏览器中同一账号可正常使用豆包，但通过协议直连（图片生成/对话/视频/豆包音乐）触发 `710022004-rate limited`（`shark_admin` / `type: "verify"` / `verify_scene: doubao_message_web`）。
2. 并发请求时后台经常只看到约 2 个账号显示“繁忙”，其余账号看起来“空闲”却未被立即派发。

### 根本原因
1. **协议层 Cookie 与指纹缺失且无浏览器回退**：
   - `browser-profile-manager.ts` 与 `account-manager.ts` 的 `STORED_BROWSER_COOKIE_NAMES` 仅保留 7 个基础 Cookie，丢弃了 `s_v_web_id`、`odin_tt`、`passport_csrf_token` 等风控 Cookie，且未同步至关联 API 渠道账号。
   - `src/doubao/client.ts` 的 `generateCookie` 仅发送 `sessionid`/`sessionid_ss`；`images.ts` 请求 `/chat/completion` 未携带 `fp`。
   - 缺少按需非驻留浏览器上下文（页面 `bdms` SDK 自动签名）回退能力及三档切换配置。
2. **账号池调度与状态显示缺陷**：
   - `AccountManager.processQueue()` 派发 1 个队列请求后直接 `return;`，导致多账号可用时不能在一次循环内派发所有可满足的等待请求。
   - `markAccountRateLimited()` 与 `applyResponsePolicy()` 设置 `cooldownUntil` 后未调度到期唤醒定时器，`cooldownUntil` 过期时等待队列不会主动恢复派发。
   - `getAccountsData()` 和 `getStats()` 未将 `status === IDLE && cooldownUntil > now` 映射为 `cooldown`，导致正在长冷却中的账号在 UI 上仍伪装成“空闲”。
   - `acquireToken()` 重复编写了不完整的 `capableAccounts` 过滤逻辑，与 `isAccountSupportingModel()` 不一致。

### 修复方案
1. **补全风控 Cookie 持久化与同步**：扩展 `STORED_BROWSER_COOKIE_NAMES`，在 `syncBrowserAccountToLinkedChannels` 同步 `browserCookies`、`browserStorageState`、`browserFingerprint`、`browserExecutablePath`，并新增 `getResolvedBrowserAuth`。
2. **新增纯风控识别与 SSE 前置嗅探模块 `src/doubao/risk-control.ts`**：提供 `buildCookieHeader`、`normalizeDoubaoRequestMode`、`isDoubaoRiskControlError` 与零字节丢失的 `peekStreamForRiskControl`。
3. **新增按需非驻留浏览器服务 `src/doubao/browser-service.ts`**：仅在需要时懒启动无头 Chromium，复用页面内 `fetch`（由 `bdms` SDK 自动签名）及单个 `__doubaoStreamBridge` 转发 SSE 流，空闲超过 `doubaoBrowserIdleCloseSeconds`（默认 60s，可设为 0 用完即关）自动关闭进程释放内存。
4. **公共客户端与系统设置接入三档模式**：在 `src/doubao/client.ts` 支持 `auto`（默认协议，风控自动切浏览器重试）/ `protocol` / `browser`，`images.ts` 与 `chat.ts` 使用动态 `fp`；在 `settings.html` 与 `admin.js` 增加「豆包请求模式」和「浏览器空闲自动关闭 (秒)」配置。
5. **修复账号池并发与冷却显示**：`processQueue()` 改为 `i--` 连续派发，新增 `scheduleQueueWakeupAt()` 到期唤醒，统一 `acquireToken` 复用 `isAccountSupportingModel()`，并在 `getAccountsData()` / `getStats()` 返回真实 `cooldown` 状态。
6. **单元测试**：新增 `tests/unit/doubao-client.test.ts`。

---

## Bug #65: 豆包浏览器模式 `page.exposeFunction` 在 fingerprint-chromium 144 下报 `this._global[this._globalBindingName] is not a function`

**日期**：2026-12-22

### 问题描述
在 `auto` 模式命中风控自动切入无头 Chromium 后，页面环境加载完成，但执行流式 `fetch` 时抛出：
`page.evaluate: TypeError: this._global[this._globalBindingName] is not a function`。

### 根本原因
实测验证 `playwright-core 1.60` + `fingerprint-chromium 144`（ungoogled-chromium）组合下，无论在 `page.goto` 前还是后调用 `page.exposeFunction`，其 CDP binding 在页面执行时均报 `this._global[this._globalBindingName] is not a function`。

### 修复方案
- 在 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 中完全移除 `page.exposeFunction("__doubaoStreamBridge", ...)`。
- 改为基于不可枚举 `Symbol.for("doubao.fetch.streams")` 的**事件驱动拉取式缓冲桥**：`page.evaluate` 发起 `fetch` 后直接返回响应头并在页面后台泵入 `ReadableStream` 分片，Node 端通过 Promise waiter 零延迟拉取分片写入 `PassThrough` 流，同时支持 `AbortController` 断流清理与零全局变量暴露。

---

## Bug #66: 豆包 3.51.0 `seedream_v55_flow` 切换为 `block_type: 10084` (`rich_media_layout_block`) 导致生图成功却报未返回图片 & 浏览器 fetch 缺 `Content-Type` 报 403

**日期**：2026-12-22

### 问题描述
1. 无风控账号请求 `Seedream 5.5` 时，上游实际已生成图片（`req_key=seedream_v55_flow`，网页会话可见成图），但接口报 `RETRY_GENERATION_EMPTY: 图片生成流结束但未返回图片`。
2. 浏览器上下文 `fetch` 请求缺少 `Content-Type: application/json`，触发 `HTTP 403 - {}`。

### 根本原因
1. 豆包新版（`pc_version=3.51.0` / `Agent-GeneralTask`）不再通过 `block_type: 2074` (`creation_block`) 下发生图结果，而是改用：
   - `block_type: 10010` (`gen_image_block`)：仅含带水印预览缩略图；
   - `block_type: 10084` (`rich_media_layout_block.media[].creation`)：包含 1536×1536 无水印原图 `image_ori_raw.url`。
   原 `src/doubao/sse.ts` 仅解析 `block_type === 2074`，因此完全漏掉了新块。
2. `DOUBAO_FAKE_HEADERS` 未显式设置 `Content-Type: application/json`，导致浏览器原生 `fetch` 发送了 `text/plain;charset=UTF-8`。

### 修复方案
- 在 [src/doubao/sse.ts](file:///d:/daima/doubao-free-api-master/src/doubao/sse.ts) 新增 `extractImageUrlsFromRichMedia()`，同时兼容 `block_type === 2074` 与 `block_type === 10084`（含 `creation_full_content`），优先提取 `image_ori_raw.url` 并按 `key` 去重，同时将 `STREAM_TIMEOUT_CONTROL` 纳入忽略控制事件。
- 在 [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts) 与 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 补齐 `Content-Type: application/json`、`DOUBAO_PC_VERSION = "3.51.0"` 与 URL 查询参数 `fp`。
- 在 [tests/unit/sse.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/sse.test.ts) 补充 `block_type: 10084` 真包解析与去重单元测试。

---

## Bug #67: `auto` 模式回退浏览器时复用协议层幂等 ID 导致 `710020702-system error | is_replay: "true"` 及缺少可见窗口排查模式

**日期**：2026-12-23

### 问题描述
1. 生产环境中 `auto` 模式协议层命中 `710022004` 后自动切换屏幕外有头浏览器重试，浏览器并未再次命中 `710022004`，但等待约 33 秒后报错：
   `[请求doubao失败]: 710020702-system error | detail={"extra":{"is_replay":"true"}}`。
2. 屏幕外有头模式移出屏幕视线，出现异常时无法直接观察浏览器窗口状态。

### 根本原因
`src/doubao/client.ts` 在 `mode === "auto"` 回退浏览器时，直接复用了协议层已发送过的同一套 `client_meta.local_conversation_id`、`messages[].local_message_id`、`block_id`、`option.unique_key`、`create_time_ms`、`web_tab_id` 与 `X-Flow-Trace`。即便协议请求被 `710022004` 拒绝，豆包服务端已登记上述幂等 ID，导致浏览器重试被判定为重放请求锁定（实测 100% 复现 `+33182ms -> 710020702 is_replay: "true"`；刷新全套 ID 后 `+24115ms -> SSE_ACK + image_ori_raw` 直接出图成功）。

### 修复方案
- 在 [src/doubao/risk-control.ts](file:///d:/daima/doubao-free-api-master/src/doubao/risk-control.ts) 新增 `refreshDoubaoReplayFields()`（深拷贝刷新 `local_conversation_id`、`local_message_id`、`block_id` 并重映射 `parent_id`、`option.unique_key`、`create_time_ms`、`req_create_time_sec`）及 `normalizeDoubaoBrowserWindowMode()`。
- 在 [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts) 新增 `prepareBrowserRetryRequest()`，在流式与非流式 `auto` 回退分支中刷新载荷幂等字段、`web_tab_id`、`X-Flow-Trace` 及 `Referer`。
- 在 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)、[src/lib/account-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/account-manager.ts)、[public/templates/settings.html](file:///d:/daima/doubao-free-api-master/public/templates/settings.html) 和 [public/js/admin.js](file:///d:/daima/doubao-free-api-master/public/js/admin.js) 将原无头开关升级为三档窗口模式 `doubaoBrowserWindowMode`（`offscreen` / `visible` / `headless`），兼容旧版 `doubaoBrowserHeadless` 布尔字段。
- 在 [tests/unit/doubao-client.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/doubao-client.test.ts) 补充 `refreshDoubaoReplayFields` 与 `normalizeDoubaoBrowserWindowMode` 单元测试。

---

## Bug #68: `DoubaoBrowserService` 自身注入特征导致 `fingerprint-chromium 144` 仍触发 `710022004` 风控

**日期**：2026-12-23

### 问题描述
修复 Bug #67 的 `710020702 is_replay` 后，`auto` 模式切入 `visible` 有头浏览器仍会在 `+213ms` 触发 `710022004 / shark_admin / verify`。

### 根本原因
排查确认 `src/doubao/browser-service.ts` 存在 4 处自伤式自动化特征暴露：
1. `addInitScript` 强行执行 `Object.defineProperty(navigator, "webdriver", ...)`，在 `navigator` 自身挂上了可检测的自有属性（而 `fingerprint-chromium` 原生已保持 `hasOwnProperty(navigator, "webdriver") === false` 且 `navigator.webdriver === false`）。
2. `browser.newContext({ userAgent })` 强行覆写 UA，破坏了 `--fingerprint-brand=Chrome` 的原生 UA 与 `sec-ch-ua` Client Hints 一致性。
3. `sanitizeBrowserHeaders` 黑名单漏放了 `axios` 模拟头（`Last-event-id`、`Cache-control`、`Pragma`、`Accept-language` 等）。
4. 未将浏览器页面实际生成的 `s_v_web_id` (`fp`) 与 `samantha_web_web_id` (`web_id`) 对齐到出站请求（且 `msToken` 等待上限 15s 偏紧）。

### 修复方案
- 在 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 中：
  - 移除 `navigator.webdriver` 覆写，仅在存在 `localStorageSeed` 时注入 `addInitScript`。
  - 移除 `newContext` 中的 `userAgent` 覆写，保留 `fingerprint-chromium` 原生 UA/CH。
  - 将 `sanitizeBrowserHeaders` 改为白名单（仅保留 `content-type`、`accept`、`agw-js-conv`、`x-flow-trace`）。
  - 页面就绪后读取并缓存真实 `pageFp` / `pageWebId`，出站请求对齐 URL `fp` 与 `ext.fp`（无已保存 Cookie 时同步对齐 `web_id` / `tea_uuid` / `device_id`），并将 `msToken` + `bdms` 等待上限放宽至 18s，移除 `fetch` 中的 `signal` 参数改用 `reader.cancel()` 管理超时与取消。

---

## Bug #69: `DoubaoBrowserService` 每次拉起空白临时上下文未复用账号绑定的持久化浏览器档案（且与已打开窗口抢锁）

**日期**：2026-12-24

### 问题描述
1. 即使在 `visible` 有头模式下（甚至实测真实 DOM 输入点击发送），临时新建的 Playwright 上下文仍会在豆包生图接口触发 `710022004 / shark_admin / verify (semantic_reasoning)`；而用户手动打开的已绑定浏览器档案（如 `data\browser-profiles\profile-dbbu38vm5w`）从不触发验证。
2. `DoubaoBrowserService` 未复用账号已绑定的 `browserUserDataDir`，且手动打开浏览器时未开启远程调试端口，并发访问同一档案时会触发 `The browser is already running for ... Use a different 'userDataDir' or stop the running browser first.` 锁冲突。

### 根本原因
1. `AccountManager.getResolvedBrowserAuth()` / `syncBrowserAccountToLinkedChannels()` 未向 `AccountContext` 透传 `browserUserDataDir` 与 `browserProfileId`。
2. `BrowserProfileManager.openProfile()` 启动手动浏览器时未携带 `--remote-debugging-port=0`，导致运行中的浏览器不会写出 `<userDataDir>/DevToolsActivePort` 供 CDP 附加。
3. `DoubaoBrowserService.getOrCreateSession()` 固定调用 `browser.newContext()` 创建空白临时上下文，丢失了持久化档案里的 IndexedDB、Cache、Service Worker、`LARK_SUITE_ACCESS_TOKEN`、`feishu_dpop_keypair` 与真实登录历史。

### 修复方案
- 在 [src/lib/account-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/account-manager.ts) 中扩展 `syncBrowserAccountToLinkedChannels()` 与 `getResolvedBrowserAuth()`，同步并解析 `browserProfileId`、`browserUserDataDir` 与 `browserFingerprintSeed`。
- 在 [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts) 的 `AccountContext` 和 `normalizeAccount()` 中透传 `browserProfileId` 与 `browserUserDataDir`。
- 在 [src/lib/browser-profile-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/browser-profile-manager.ts) 的 `openProfile()` 中增加 `--remote-debugging-port=0`。
- 在 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 实现三级档案复用：
  1. 绑定档案正在运行（`<userDataDir>/DevToolsActivePort` 且 `/json/version` 可达）→ `chromium.connectOverCDP()` 附加并复用已有 `doubao.com` 标签页，空闲清理仅断开 CDP 不关窗；
  2. 绑定档案未运行 → `chromium.launchPersistentContext(userDataDir, ...)` 使用该档案原指纹种子与 `--remote-debugging-port=0` 启动，空闲清理关闭上下文释放锁；
  3. 无绑定档案的纯 `sessionid` 账号 → 保留原有 `browser.newContext()` 临时上下文回退。
  同时在 `cdp` / `persistent` 模式下始终将出站请求 `web_id` / `tea_uuid` / `device_id` 对齐至页面真实的 `samantha_web_web_id`。

---

## Bug #70: 浏览器请求手动覆写 `msToken`/`device_id`、删会话走假协议污染账号、风控 90s 死循环重试及本地硬编码额度限制

**日期**：2026-12-29

### 问题描述
1. 浏览器模式下仍手动向 URL 拼入旧 `msToken` 并把 `device_id` 覆写成 `pageWebId`，破坏了 `bdms` fetch hook 的实时 `msToken`/`a_bogus` 签名及 `LARK_SUITE_ACCESS_TOKEN.web_device_id` 一致性。
2. 每次生图完成后 `removeConversation()` 强制 `skipBrowserMode: true`，携带假 `msToken`、假 `a_bogus` 和过期 `Sec-Ch-Ua` 走 Node `axios` 发请求，污染同账号风控评分。
3. 触发 `710022004` / `shark_admin` / `verify` 后仅冷却 `90s` 并反复换号重试，导致整池账号连续撞墙进入长期验证态。
4. 账号池依赖本地固定每日上限（如 `50/5/20`）拦截请求，不符合“仅在上游返回生成次数已达上限时才停止当日该类型调度”的实际需求。

### 修复方案
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)：
  - 浏览器 `fetch` 前剥离 URL 中的 `msToken` 与 `a_bogus`，交由页面 ByteDance `bdms` hook 自动从 Cookie 注入与签名；
  - 移除对 `device_id` 的覆写（仅对齐 `web_id` / `tea_uuid`）；
  - 优化 `prepareDoubaoPage()` 等待条件（检测到 `window.bdms` 且已有 cookie/msToken 即就绪，上限收敛至 12s）；新增 `hasActiveSession()`。
- [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts)：
  - `DoubaoRequestOptions` 增加 `forceBrowserMode`；
  - `removeConversation()` 在 `browser` 模式或 `auto` 模式存在活跃浏览器会话时走浏览器 `fetch()`，不再发送假签名 Node 协议请求。
- [src/lib/scheduler.ts](file:///d:/daima/doubao-free-api-master/src/lib/scheduler.ts) 与 [src/lib/route-executor.ts](file:///d:/daima/doubao-free-api-master/src/lib/route-executor.ts)：
  - 新增 `isCaptchaRiskError()` 精准识别 `710022004` / `shark_admin` / `verify`；
  - 命中人机验证错误时标记账号 `needsCaptcha = true` 暂停调度（重试日志标注 `[需验证]`）；命中上游生成上限时写入当日 `exhaustedToday[type] = true`。
- [src/lib/account-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/account-manager.ts)、[src/api/routes/admin.ts](file:///d:/daima/doubao-free-api-master/src/api/routes/admin.ts)、[public/js/admin.js](file:///d:/daima/doubao-free-api-master/public/js/admin.js)、[public/templates/accounts.html](file:///d:/daima/doubao-free-api-master/public/templates/accounts.html)、[public/admin.html](file:///d:/daima/doubao-free-api-master/public/admin.html)：
  - 新增 `AccountStatus.CAPTCHA`（`需验证`）、`markAccountNeedsCaptcha()`、`resetAccountCaptcha()`、`markAccountTypeExhaustedToday()` 及 `POST /admin/accounts/:id/reset-captcha`；
  - 浏览器账号同步最新登录态至关联渠道时自动解除 `needsCaptcha`；
  - 后台渠道列表增加「去验证」「解除风控」按钮及状态统计角标；
  - 移除本地固定次数拦截与编辑弹窗的固定上限输入框，改展示今日实际消耗及 `(已满)` 标记（次日零点或点重置自动恢复）。
- [tests/unit/scheduler.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/scheduler.test.ts)：补充 `isCaptchaRiskError()` 单元测试。

---

## Bug #71: `Bug #70` 修改引入 `prepareDoubaoPage` 提前退出（`msToken=none`）及随机 `DeviceID` 回归暴露

**日期**：2026-12-29

### 问题描述
部署 `aaa8bbc` 后，3 个持久化档案账号（`176` / `175` / `137113`）均在页面加载仅 `1.4~2.0s` 后就打印 `msToken=none` 并发出 `/chat/completion`，且 `DeviceID` 退回了 `accounts.json` 中的随机占位值（如 `7921527986668146250`），导致连续触发 `710022004`。

### 根本原因
1. `prepareDoubaoPage()` 判断就绪时包含了 `document.cookie.includes("s_v_web_id=")`。持久化档案磁盘里始终已存在旧 `s_v_web_id`，导致等待循环在 `mssdk.bytedance.com` 签发实时 `msToken` 之前就提前退出。
2. 移除 `device_id` 对齐后，直接透传了 `accounts.json` 建号时随机生成的 `DeviceID`，未与真实登录态 `LARK_SUITE_ACCESS_TOKEN` JWT 中的 `session_extra.web_device_id` 对齐。
3. 浏览器 `fetch()` 缺少 `x-tt-passport-csrf-token` 头，且缺少出站 `/chat/completion` 实际签名参数诊断日志。

### 修复方案
- 在 [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 中：
  - `prepareDoubaoPage()` 移除 `s_v_web_id=` 提前退出条件，等待 `window.bdms` 就绪且拿到实时 `session.msToken` 或 `.bytedance.com`/`.doubao.com` 的 `msToken` Cookie（>=120 字符，上限 `18s`）；`cdp` / `persistent` 会话不再用 `accounts.json` 旧 `msToken` 初始化。
  - 新增 `extractDeviceIdFromLarkToken()` 从 `LARK_SUITE_ACCESS_TOKEN` JWT 解析真实 `web_device_id`（回退 `pageWebId`），出站请求对齐 `device_id` / `web_id` / `tea_uuid` / `fp` 及实时 `msToken`。
  - 在流式与非流式浏览器 `fetch()` 中自动读取并附带 `x-tt-passport-csrf-token`。
  - 新增 `request` 监听器输出 `/chat/completion` 实际出站的 `msToken` / `a_bogus` / `device_id` / `web_id` / `fp` 诊断日志。

---

## Bug #72: Playwright `launchPersistentContext` + CDP 触发 `710022004`，改为干净 `spawn` + 自动加载 `doubao-bridge` 扩展桥接（零 Playwright、零 CDP、按需启停）

**日期**：2026-12-29

### 问题描述
对比实测（同一台机器、同一浏览器、同一账号）：
- 携带完整 `msToken`（184 位）、`a_bogus`（184 位）、`fp`、`web_id`、`device_id`、`x-tt-passport-csrf-token` 时，Playwright `launchPersistentContext` + `page.evaluate(fetch)` 仍会在 `+295ms` 命中 `710022004`；
- 相同请求参数通过原生 Chrome 加载 `doubao-bridge` 扩展在页面 `MAIN` world 直接调用 `window.fetch()`，连续多次点击均直接通过风控（`SSE_ACK_PASSED`）。

### 根本原因
`playwright-core` 底层硬编码注入了 `--enable-unsafe-swiftshader`、`--no-sandbox`、`--disable-extensions`、`--remote-debugging-pipe` 等 35+ 自动化标志以及 CDP 调试上下文，导致 `shark_admin` 将请求判定为自动化环境。

### 修复方案
- 新增 Chrome MV3 扩展 [browser-extension/doubao-bridge/](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge)（含 `runtime-config.json` 自动同步端口，默认优先读取 `runtime-config.json`）。
- 新增服务端 HTTP 长轮询流式桥接 [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts) 与路由 [src/api/routes/extension.ts](file:///d:/daima/doubao-free-api-master/src/api/routes/extension.ts)（`/_ext/*`），按 `sessionid` 精确匹配账号隔离多开，并新增 `waitForClientReady()` / `activeRequests` / `disconnectClientByToken()` 支撑按需启停。
- [src/lib/browser-profile-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/browser-profile-manager.ts) 新增 `syncBridgeRuntimeConfig()` 并在 `openProfile()` 自动附带 `--load-extension=.../browser-extension/doubao-bridge`。
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts) 升级调度优先级：在线扩展直接复用；绑定持久化档案且非 `headless` 时用干净 `spawn(chrome.exe)` + `--load-extension` 按需拉起（实测 `fingerprint-chromium 144` 可正常加载并生成 Service Worker / `Local Extension Settings`），空闲超时自动 `taskkill /T /F`（Linux/macOS `SIGTERM`）释放内存；仅无绑定档案或 `headless` 回退原有 Playwright 路径。

---

## Bug #73: 协议层混入关联浏览器 Cookie/旧 `fp` 导致秒风控，及 `doubao-bridge` 扩展 Cookie 权限不足导致上线超时

**日期**：2026-12-29

### 问题描述
1. 同一账号（`611a...0b20`）走纯协议模式时：未关联浏览器的渠道（`Cookies=0` + 默认 `FP`）可直接出图，而关联了浏览器档案的渠道（`Cookies=13` + 浏览器 `FP`）秒触发 `710022004`。
2. 干净 `spawn` 拉起 `fingerprint-chromium 144` + `doubao-bridge` 扩展后，服务端报错 `等待干净浏览器扩展上线就绪超时`。

### 根本原因
1. `src/doubao/client.ts` 将浏览器同步的完整 `browserCookies`（`ttwid` / `s_v_web_id` / `odin_tt` 等）、浏览器 `fp` 与旧 `msToken` 直接塞进了无 `a_bogus` 的裸 `axios` 协议请求中，反而触发 `shark_admin` 严格核验。
2. 实测检查 `doubao-bridge` Service Worker `lastState` 发现扩展已正常加载且 `hasTab=true, hasBdms=true`，但 `sessionMasked="none", msTokenLen=0`——因 `manifest.json` 仅声明 `"https://www.doubao.com/*"` 而缺少 `"https://*.doubao.com/*"` / `"https://doubao.com/*"`，且 `background.js` 仅按 `domain` 查询导致 `chrome.cookies.getAll` 返回空数组。

### 修复方案
- [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts)：纯协议请求改为只发干净 `Cookie: sessionid=<token>` + 默认 `DOUBAO_DEFAULT_FP`（不混入 `browserCookies`、浏览器 `fp`、`userAgent` 或旧 `msToken`）；保留账号与浏览器档案的关联关系，供定时保活续期与浏览器/扩展兜底模式使用。
- [browser-extension/doubao-bridge/manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)：`host_permissions` 补充 `"https://*.doubao.com/*"` 与 `"https://doubao.com/*"`，版本号升至 `1.0.1` 以刷新已缓存的 MV3 Service Worker。
- [browser-extension/doubao-bridge/background.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/background.js)：`readAllDoubaoCookies()` 同时按 `url` 与 `domain` 查询并去重合并，`sessionId` 依次兜底 `sessionid` / `sessionid_ss` / `sid_tt`；存在豆包标签页时即使暂未检测到 `sessionid` 也上报 `/_ext/poll` 以便服务端输出诊断，并给空响应加 `300ms` 防空转延时。
- [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts)：未带 `sessionId` 的初始化轮询封顶 `1.5s`，且仍严格按 `sessionId === token` 匹配账号防止串号。

---

## Bug #74: 未交互新标签页触发 `710022004`，新增扩展/协议一次性预热（`/alice/user/config/pull` + `pc_version=3.51.5`）及持续时长记录

**日期**：2026-12-29

### 问题描述
用户实测发现：即使用原生 Chrome 加载 `doubao-bridge` 插件，刚打开新标签页未交互时直接发请求也会命中 `710022004`；随便点击一下页面或对话框（伴随触发 `POST /alice/user/config/pull`，`{"objects":[145],"reason":2}`，网页版本已升至 `3.51.5`）后即可连续无限请求不再风控。

### 修复方案
- [browser-extension/doubao-bridge/page-bridge.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/page-bridge.js) & [manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)（升至 `1.0.2`）：
  - 首次 `/chat/completion` 前自动派发一次 `pointer/mouse/click/focus` 页面交互事件并调用 `POST /alice/user/config/pull`（`{"objects":[145],"reason":2}`，`pc_version=3.51.5`）；
  - 不做定时轮询，仅在触发 `710022004` 时记录持续时长/请求次数并清空标记，下次请求自动重新预热。
- [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts)：
  - `DOUBAO_PC_VERSION` 升至 `"3.51.5"`；
  - 纯协议模式发送 `/chat/completion` 前按账号仅预热一次 `POST /alice/user/config/pull`（并发去重）；
  - 命中风控时日志输出本次预热持续秒数/分钟数及期间请求次数，写入历史记录（每账号保留最近 20 条）；在 `protocol` 模式下若非当次刚预热则自动重预热并重试 1 次。
- [src/api/routes/extension.ts](file:///d:/daima/doubao-free-api-master/src/api/routes/extension.ts)：`GET /_ext/status` 增加 `protocolWarmups` 字段供随时查看各账号预热持续时间与历史记录。

---

## Bug #75: 扩展冷启动硬等 `msToken` 16s、`killManagedProcess` 异步强杀 7ms 撞锁及参考图上传后缺少预热

**日期**：2026-12-29

### 问题描述
1. 按需拉起浏览器 + 扩展时，即便 `hasBdms` 与 `sessionid` 已就绪，仍被卡在 `+16187ms` 才放行请求，且未采到 `msToken` 时一直停在 `1.5s` 短轮询。
2. 首次启动超时后仅过 `7ms`，下一次请求再次拉起同一档案报错 `该账号绑定浏览器档案可能已被未加载插件的旧窗口占用`；存活进程也缺乏稳健复用与保活缓冲。
3. 上传参考图时的 `/alice/resource/prepare_upload` 未走纯协议，提前拉起浏览器；且在参考图就绪后 `20000ms` 等待期间既未保活也未提前触发 `config/pull` 预热，导致真正发送 `/chat/completion` 时才 0ms 紧贴预热。

### 根本原因
1. `src/doubao/extension-bridge.ts` 的 `waitForClientReady()` 与 `poll()` 均硬依赖 `msToken.length >= 120`；实际上扩展走页面 `MAIN world` 原生 `window.fetch()` 时 `bdms` 会自动注入 `msToken`/`a_bogus`，无需硬等 16 秒；同时 `CLIENT_STALE_MS`（45s）与心跳（15s）对长等待偏紧。
2. `src/doubao/browser-service.ts` 的 `killManagedProcess()` 调用 `execFile("taskkill", ...)` 后未等待进程真正退出即返回，导致 `managedExtLaunchPromises` 提前释放，7ms 后新进程与未退尽的旧进程撞 `SingletonLock`。
3. `src/doubao/uploader.ts` 的 `acquireUploadAuth()` 缺少 `skipBrowserMode: true`，且 `src/api/controllers/images.ts` 的 `waitBeforeImageGenerationIfNeeded()` 未并行执行 `config/pull` 预热与活跃度刷新。

### 修复方案
- [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts)：`CLIENT_STALE_MS` 放宽至 `90_000`；新增 `isClientReady()`（仅要求 `sessionId && hasBdms && (webId || fp)`，不再硬等 `msToken`），4s 兜底并补充超时在线客户端诊断日志；新增 `touchClientActivity()`；`poll()` 在 `sessionId` 变化时记录日志并按 `isClientReady()` 切换长轮询；请求日志补充 `fp`。
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)：`killManagedProcess()` 改为 `async` 并通过 `pendingKillPromises` 等待 `taskkill` 与子进程退出（上限 3s，Windows 额外 250ms 释放文件锁）；`ensureCleanExtensionProcess()` 先等待同账号旧强杀完成，存活进程直接复用并刷新 `lastUsed`；新增 `touchAccountActivity()`；`cleanupIdleSessions()` 与异常分支均 `await killManagedProcess()`。
- [browser-extension/doubao-bridge/content-relay.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/content-relay.js)、[background.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/background.js)、[page-bridge.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/page-bridge.js)、[manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)（升至 `1.0.3`）：心跳缩至 `10s`；`readAllDoubaoCookies()` 补充全局 `name: "msToken"` 兜底读取；`ensurePageWarmup()` 增加 `600ms` 缓冲间隔；`handleFetchJob()` 对服务端显式 `/alice/user/config/pull` 同步更新 `pageWarmedAt` 避免重复预热。
- [src/doubao/uploader.ts](file:///d:/daima/doubao-free-api-master/src/doubao/uploader.ts)：`/alice/resource/prepare_upload` 加上 `skipBrowserMode: true` 走干净协议直连。
- [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts) & [src/api/controllers/images.ts](file:///d:/daima/doubao-free-api-master/src/api/controllers/images.ts)：新增导出 `warmupDoubaoSession()`（`browser` 模式走浏览器/扩展上下文，其余走协议预热）；参考图就绪后并行执行 `warmupDoubaoSession()` 与延时等待，并调用 `doubaoBrowserService.touchAccountActivity(context)`。

---

## Bug #76: 扩展冷启动仅 +2.5s 抢跑引发 710022004、`killManagedProcess` 幽灵重连与旧端口残留

**日期**：2026-12-30

### 问题描述
1. 生产日志 `1.txt` 显示按需拉起浏览器 + 扩展后约 `+2.5s` 立即发送 `/chat/completion`，多个账号连续命中 `710022004`；但对照实验证实：对同一账号（`175`）手动打开浏览器、**不点击网页也不点击插件自测**、仅等待豆包输入框完全加载（约 8 秒）后单发同一段 300 字 Prompt 即可直接通过。
2. 空闲关闭进程时出现“自动关闭后 300ms 又打印插件已连接”及 `cleanupIdleSessions` 并发重复打印关闭同一 PID（`67004`）。
3. 账号 `176`（`profile-dbbu38vm5w`）在 `23:46` 连续两次等待上线超时且未出现在在线列表，排查可能为旧自定义端口（如 `customServerUrl` 缓存 `5566`）未回退到 `runtime-config.json` 当前端口（`7000`）。

### 根本原因
1. `src/doubao/extension-bridge.ts` 原 `isClientReady()` 仅校验 `sessionId && hasBdms && (webId || fp)`；因 `webId` 位于 `localStorage`、`fp` 位于 Cookie，页面刚打开 `bdms` 刚声明但 SPA 与输入框尚未渲染完成时就被放行抢跑。
2. `src/doubao/browser-service.ts` 在 `taskkill` 之前先调用 `disconnectClientByToken()` 唤醒挂起的 `/_ext/poll`，导致进程退出前插件抢发一次幽灵重连；且 `cleanupIdleSessions()` 缺少并发互斥锁。
3. `browser-extension/doubao-bridge/background.js` 对 `chrome.storage.local` 内的 `customServerUrl` 无失联回退探测机制。

### 修复方案
- [browser-extension/doubao-bridge/page-bridge.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/page-bridge.js)、[background.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/background.js)、[manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)（升至 `1.0.4`）：`readPageEnv()` 与 `/_ext/poll` 新增上报 `pageLoaded`（`document.readyState === "complete"`）与 `hasInputBox`（输入框 DOM 是否已渲染）；当 `customServerUrl` 连接失败且与 `runtime-config.json` 不一致时自动探测 `${runtimeDefaultUrl}/ping`，可达则清除旧 `customServerUrl` 并立即重连。
- [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts)：新增 `PAGE_SETTLE_MS = 2_500`、`hasBaseReady()`、`isPageUiReady()` 与 `inputReadyAt`；就绪判定改为页面加载完成、输入框已渲染且稳定满 2.5s（已打开的窗口复用时 0ms 放行，12s 兜底防改版死等）；状态与超时日志补充 `pageLoaded` / `hasInputBox` / `readyAgeMs`。
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)：`killManagedProcess()` 改为等待 `taskkill` 与子进程退出（及 Windows 250ms 缓冲）后再调用 `disconnectClientByToken()`；`request()` 优先级 0 入口先等 `pendingKillPromises` 再 `waitForClientReady(token, 20_000)`；新增 `cleaningIdle` 防止 `cleanupIdleSessions()` 并发重入。

#### 后续加固（自查补齐，`manifest.json` 升至 `1.0.5`）
- [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts)：新增 `connectedAt` / `reportsPageState` / `fallbackReady`；未上报 UI 状态的旧扩展按连接满 4s 兼容放行；12s 兜底放行后记忆 `fallbackReady = true`（仅在页面实际刷新/重载或原已就绪后掉回未就绪时重置），避免后续请求重复卡 12s。
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)：优先级 0 的 `waitForClientReady()` 增加掉线检测回调，若等待期间旧窗口关闭/断连立即中止并回退优先级 1 按需重拉。
- [browser-extension/doubao-bridge/page-bridge.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/page-bridge.js)：新增 `hasVisibleInputBox()` 校验宽高 `> 0` 且非 `display:none`/`visibility:hidden`，防止隐藏骨架屏误判就绪。
- [browser-extension/doubao-bridge/background.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/background.js)：旧自定义端口回退探测 `${runtimeDefaultUrl}/ping` 增加 `AbortController` + `3000ms` 超时控制。

---

## Bug #77: SSE 无消息控制/错误事件被硬编码误判为「人机验证」并刷屏 837 条、缺少扩展版本号上报

**日期**：2026-12-30

### 问题描述
1. 生产日志 `1.txt` 中连续 5 次在 `SSE_ACK` 通过校验 1.3 秒后突然抛出 `Error: [请求doubao失败]: 触发频率限制或人机验证`，既无 `710022004` 也无 `detail`，且同一条流继续每秒 ~10 次吐出事件刷出 837 条报错，并误触发 90s 冷却与换号重试。
2. 所有 5 个在线客户端长期上报 `pageLoaded=false, hasInputBox=false, readyAgeMs=0`，无法从日志直接确认浏览器实际加载的扩展版本。

### 根本原因
1. `src/doubao/sse.ts` 的 `parseNewSseEvent()` 对任何不带 `error_msg` 的 `STREAM_ERROR` 或非 0 `code` 事件均硬编码文案 `"触发频率限制或人机验证"`，导致调度器误判。
2. `src/api/controllers/images.ts` 的 `receiveStream()` 与 `createTransStream()` 在 `catch (err)` 分支未置结束标志也未调用 `stream.destroy()`，导致后续分片持续进入 `parser.feed()`。
3. `browser-extension/doubao-bridge/background.js` 未在 `/_ext/poll` 中上报 `extVersion`。

### 修复方案
- [src/doubao/sse.ts](file:///d:/daima/doubao-free-api-master/src/doubao/sse.ts) & [tests/unit/sse.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/sse.test.ts)：无 `errMsg` 时不再硬编码 `"触发频率限制或人机验证"`，改为透出 `${eventName}(code=${errCode}) raw=<截断JSON>`，并补充单元测试覆盖。
- [src/api/controllers/images.ts](file:///d:/daima/doubao-free-api-master/src/api/controllers/images.ts)：`receiveStream()` 与 `createTransStream()` 的 `catch (err)` 立即置结束标志并调用 `stream.destroy()` 停止继续读取。
- [browser-extension/doubao-bridge/background.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/background.js)、[manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)（升至 `1.0.6`）& [src/doubao/extension-bridge.ts](file:///d:/daima/doubao-free-api-master/src/doubao/extension-bridge.ts)：新增上报、记录并打印 `extVersion`。

---

## Bug #78: 带图对话丢弃 system 提示词且多轮重试丢失前序消息图片附件（导致 Midscene 自检失败）

**日期**：2026-12-30

### 问题描述
Midscene（`@midscene/computer`）调用 `POST /v1/chat/completions` 进行桌面视觉自检时报错：`AI response error: 缺少桌面截图内容，无法识别可见窗口与任务栏状态`。日志显示：
1. 第 1 次请求成功上传截图（`图片数=1`），但豆包未按 `<seed:tool_call>` XML 格式回复，Midscene 报错 `Missing required Seed extract_data tool call`；
2. 第 2 次重试请求末尾追加了纯文本纠错消息，结果上传 `图片数=0`，豆包按 XML 回复“缺少桌面截图内容”。

### 根本原因
1. `src/api/controllers/chat.ts` 的 `messagesPrepare()` 存在错误分支 `if (hasImages) { finalContent = cleanedLastText; }`，只要包含图片就丢弃了完整拼接的 `content`（含 `system` 中的 `<seed:tool_call>` 指令与历史上下文）。
2. `extractRefFileUrls()` 仅扫描 `messages[messages.length - 1]`，导致无状态 OpenAI 请求在末尾追加纯文本纠错/追问消息时漏掉前序消息中的图片附件。

### 修复方案
- [src/doubao/chat-prepare.ts](file:///d:/daima/doubao-free-api-master/src/doubao/chat-prepare.ts)（新增零依赖纯函数模块，对齐 `src/doubao/sse.ts` / `risk-control.ts` 架构便于 `node --test` 直接导入）：
  - `extractRefFileUrls(messages, isRefConv)` 在 `isRefConv === false`（无状态请求）时顺序遍历全部 `messages` 并用 `Set` 去重保序返回；仅在 `isRefConv === true` 时只扫描最后一条消息。
  - `messagesPrepare()` 改为 `refs.length > 0` 或任意消息含附件即注入附件引导 system 提示，并移除 `if (hasImages) { finalContent = cleanedLastText; }` 分支，统一保留完整 `stripBase64Noise(content)`。
- [src/api/controllers/chat.ts](file:///d:/daima/doubao-free-api-master/src/api/controllers/chat.ts)：复用 `@/doubao/chat-prepare.ts` 中的 `extractRefFileUrls`、`messagesPrepare`、`maskBase64InString`、`TOOL_CALL_START`/`TOOL_CALL_END`，并同步更新 `createCompletion()` 与 `createCompletionStream()` 调用点。
- [tests/unit/chat-prepare.test.ts](file:///d:/daima/doubao-free-api-master/tests/unit/chat-prepare.test.ts)：新增 4 个单元测试覆盖单轮带图保留 `<seed:tool_call>`、多轮重试提取前序图片、`isRefConv=true` 边界与重复 URL 去重。

---

## Bug #79: Chromium 144 `--load-extension` 缓存旧版 MV3 Service Worker 导致 `ext=unknown` 与 `4s` 抢跑、删会话漏判扩展连接及预热点击选中隐藏节点

**日期**：2027-01-01

### 问题描述
1. 尽管磁盘上与 `chrome://extensions` 卡片均显示 `Doubao API Bridge 1.0.6`，生产日志 `1.txt` 中所有扩展连接仍持续打印 `ext=unknown | pageLoaded=false | hasInputBox=false | readyAgeMs=0`，导致后端无法等待页面与输入框渲染稳定，全部退化为连接后 `4.0s ~ 4.3s` 抢跑发请求（并发冷启动阶段 12/16 命中 `710022004`）。
2. `auto` 模式下扩展请求成功出图后，后续 `removeConversation()` 仍打印 `Mode=auto(skipBrowser)` 并走协议层发送 `/samantha/thread/delete`。
3. `page-bridge.js` 的 `simulatePageInteraction()` 使用 `document.querySelector(...)` 取首个匹配节点，可能选中不可见或零尺寸元素。

### 根本原因
1. 对本地 `profile-u8cyyaa4s8` 副本实测复现：Chromium 144 通过 `--load-extension` 加载已安装过旧版的档案时，不会自动刷新 `<userDataDir>\Default\Service Worker\ScriptCache` 中的旧版 `background.js`（虽然 `chrome://extensions` 从磁盘 `manifest.json` 显示新版本号），删除 `Default\Service Worker` 目录后重启即可立即加载新版。
2. `DoubaoBrowserService.hasActiveSession()` 仅检查旧 Playwright `this.sessions`，未纳入 `managedExtProcesses` 与 `doubaoExtensionBridge.hasConnectedClient(token)`。
3. `simulatePageInteraction()` 未复用 `hasVisibleInputBox()` 中的可见性过滤逻辑。

### 修复方案
- [src/lib/browser-profile-manager.ts](file:///d:/daima/doubao-free-api-master/src/lib/browser-profile-manager.ts)：新增 `refreshBridgeServiceWorkerCacheIfNeeded(userDataDir, extDir)`，计算 `manifest.json` + `background.js` 的 SHA-256 前 16 位并与 `<userDataDir>\.doubao-bridge-sw-hash` 比对；不一致时先清理 `Default\Service Worker`（若文件被运行中浏览器占用则仅记录 warning 且不更新标记，以便下次冷启动重试）再写入新哈希；在 `openProfile()` 启动前调用。
- [src/doubao/browser-service.ts](file:///d:/daima/doubao-free-api-master/src/doubao/browser-service.ts)：在 `ensureCleanExtensionProcess()` 的 `spawn()` 之前调用 `refreshBridgeServiceWorkerCacheIfNeeded()`；扩展 `hasActiveSession(key, token)` 同时检测存活的 `managedExtProcesses` 与在线扩展连接。
- [src/doubao/client.ts](file:///d:/daima/doubao-free-api-master/src/doubao/client.ts)：`removeConversation()` 改为调用 `doubaoBrowserService.hasActiveSession(sessionKey, context.token)`。
- [browser-extension/doubao-bridge/page-bridge.js](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/page-bridge.js) & [manifest.json](file:///d:/daima/doubao-free-api-master/browser-extension/doubao-bridge/manifest.json)（升至 `1.0.7`）：提取 `findVisibleInputBox()`，统一供 `hasVisibleInputBox()` 与 `simulatePageInteraction()` 使用。
