/**
 * OMP 配置键的中文说明。
 * 记忆组（memory / memories / autolearn / mnemopi / hindsight）全量翻译；
 * 其他组收录常用键。未收录的键由调用方回退到 OMP 自带的英文说明。
 */
const ZH_DESC: Record<string, string> = {
  // —— 记忆后端 ——
  'memory.backend': '记忆后端：off=关闭；local=本地摘要管道；hindsight=Hindsight 远程记忆；mnemopi=本地 SQLite（Mnemopi）；sharpshooter=Sharpshooter',

  // —— 记忆抽取管道（memories.*） ——
  'memories.enabled': '启用长期记忆抽取管道（从会话中自动提炼记忆）',
  'memories.maxRolloutsPerStartup': '每次启动最多处理的会话 rollout 数',
  'memories.maxRolloutAgeDays': 'rollout 最大保留天数（超过则不再处理）',
  'memories.minRolloutIdleHours': 'rollout 最小空闲小时数（会话闲置不足此值不处理）',
  'memories.threadScanLimit': '单次扫描的线程数上限',
  'memories.maxRawMemoriesForGlobal': '全局原始记忆条数上限',
  'memories.stage1Concurrency': '阶段一（原始抽取）并发数',
  'memories.stage1LeaseSeconds': '阶段一任务租约时长（秒）',
  'memories.stage1RetryDelaySeconds': '阶段一失败重试延迟（秒）',
  'memories.phase2LeaseSeconds': '阶段二（归纳整合）租约时长（秒）',
  'memories.phase2RetryDelaySeconds': '阶段二失败重试延迟（秒）',
  'memories.phase2HeartbeatSeconds': '阶段二心跳间隔（秒）',
  'memories.rolloutPayloadPercent': 'rollout 负载采样百分比',
  'memories.phase1InputTokenLimit': '阶段一输入 token 上限',
  'memories.fallbackTokenLimit': '回退 token 上限',
  'memories.summaryInjectionTokenLimit': '记忆摘要注入上下文的 token 上限',

  // —— 自动沉淀经验（autolearn.*） ——
  'autolearn.enabled': '代理停止后，提示它把经验沉淀到长期记忆，并创建/增强独立的受管技能',
  'autolearn.autoContinue': '开启时停止后自动跑一轮私密捕获（额外消耗 token）；关闭则仅保留常驻 auto-learn 指导',
  'autolearn.minToolCalls': '触发自动学习所需的最少工具调用次数',
  'autolearn.maxTurns': '自动学习最多允许的轮数',

  // —— Mnemopi 本地 SQLite 记忆（mnemopi.*） ——
  'mnemopi.dbPath': 'SQLite 数据库路径；前导 ~ 表示主目录；留空默认使用 agent 记忆目录',
  'mnemopi.bank': '共享记忆库基础名；按项目模式会据此派生出项目本地记忆库',
  'mnemopi.scoping': '记忆作用域：global=单一共享库；per-project=按 cwd 隔离；per-project-tagged=项目本地写入且全局可见',
  'mnemopi.embeddingVariant': '本地嵌入模型族：en=英文更强的模型；multilingual=跨语言模型。更改后需重建索引',
  'mnemopi.autoRecall': '每个会话首轮自动召回本地记忆',
  'mnemopi.recallRelevance': '自动召回后，先让判定模型角色评估每条记忆与任务的相关性，再决定是否注入',
  'mnemopi.autoRetain': '把已完成的对话轮次留存进本地 Mnemopi 记忆',
  'mnemopi.polyphonicRecall': '融合图、事实、向量与时间线多路召回，使关联记忆无需关键词匹配也能浮现',
  'mnemopi.enhancedRecall': '缓存相同选项的重复/相似查询召回结果；任何记忆写入都会清空缓存',
  'mnemopi.proactiveLinking': '新记忆存入时即纳入情节图，并与相关实体/记忆建立链接',
  'mnemopi.noEmbeddings': '强制只用确定性全文检索（FTS）召回，不用向量嵌入',
  'mnemopi.embeddingModel': '高级：显式指定嵌入模型 id，覆盖 embeddingVariant；留空则用 embeddingVariant',
  'mnemopi.embeddingApiUrl': '可选的 OpenAI 兼容嵌入端点（传给 Mnemopi）',
  'mnemopi.embeddingApiKey': '可选的嵌入 API 密钥（传给 Mnemopi）',
  'mnemopi.embeddingQueryPrefix': '召回查询在嵌入前前置的文本，面向指令微调嵌入器（如 Qwen3-Embedding、E5）',
  'mnemopi.embeddingInputType': '嵌入请求附带 input_type（召回为 query、存储为 passage）；NVIDIA NIM 非对称嵌入需要',
  'mnemopi.denseMinCosine': '稠密向量召回的最小余弦相似度阈值',
  'mnemopi.llmMode': 'LLM 使用模式：不用 LLM / 在线模型（取 /models 的 MEMORY 角色，否则 TINY，再否则 @smol）/ 远程 OpenAI 兼容端点',
  'mnemopi.llmBaseUrl': 'Mnemopi 远程模式的 OpenAI 兼容 LLM 端点',
  'mnemopi.llmApiKey': 'Mnemopi 远程模式的 LLM API 密钥',
  'mnemopi.llmModel': 'Mnemopi 远程模式的 LLM 模型名',
  'mnemopi.retainEveryNTurns': '每 N 轮留存一次记忆',
  'mnemopi.recallLimit': '单次召回条数上限',
  'mnemopi.recallContextTurns': '召回附带的上下文轮数',
  'mnemopi.recallMaxQueryChars': '召回查询最大字符数',
  'mnemopi.injectionTokenLimit': '记忆注入上下文的 token 上限',
  'mnemopi.debug': '输出 Mnemopi 调试日志',

  // —— Hindsight 远程记忆（hindsight.*） ——
  'hindsight.apiUrl': 'Hindsight 服务地址（云端或自托管）',
  'hindsight.apiToken': 'Hindsight 服务的 Bearer 令牌',
  'hindsight.bankId': '记忆库标识（默认取项目名）',
  'hindsight.bankIdPrefix': '记忆库标识前缀',
  'hindsight.scoping': '记忆作用域：global=单一共享库；per-project=按 cwd 隔离；per-project-tagged=共享库加项目标签',
  'hindsight.globalScope': '允许 retain/learn 使用 global 作用域，存不带项目标签的记忆，使所有项目都能召回',
  'hindsight.bankMission': '记忆库使命说明（影响归纳方向）',
  'hindsight.retainMission': '留存任务说明（影响提炼方式）',
  'hindsight.autoRecall': '每个会话首轮自动召回记忆',
  'hindsight.autoRetain': '每 N 轮及会话边界留存转录到记忆',
  'hindsight.retainMode': '留存模式：full-session=每会话 upsert 一份文档；last-turn=分块留存',
  'hindsight.retainEveryNTurns': '每 N 轮留存一次',
  'hindsight.retainOverlapTurns': '留存时分块重叠的轮数',
  'hindsight.retainContext': '留存时附带的上下文来源',
  'hindsight.conversationTags': '会话标签（用于过滤/归类记忆）',
  'hindsight.recallBudget': '召回预算（low/mid/high，控制召回量）',
  'hindsight.recallMaxTokens': '召回结果最大 token 数',
  'hindsight.recallContextTurns': '召回附带的上下文轮数',
  'hindsight.recallMaxQueryChars': '召回查询最大字符数',
  'hindsight.recallTypes': '召回的记忆类型（world=世界知识、experience=经验等）',
  'hindsight.debug': '输出 Hindsight 调试日志',
  'hindsight.requestTimeoutMs': '请求超时（毫秒）',
  'hindsight.reflectTimeoutMs': 'reflect 超时（毫秒）',
  'hindsight.recallTimeoutMs': '召回超时（毫秒）',
  'hindsight.retainTimeoutMs': '留存超时（毫秒）',
  'hindsight.mentalModelsEnabled': '启动时把精选的 reflect 摘要（心智模型）读入开发者指令',
  'hindsight.mentalModelAutoSeed': '会话启动时创建内置心智模型（项目约定、项目决策、用户偏好）',
  'hindsight.mentalModelMaxTokens': '心智模型最大 token 数',
  'hindsight.mentalModelMaxRenderChars': '心智模型最大渲染字符数',

  // —— 其他常用键 ——
  'autoResume': '自动恢复上次会话',
  'update.channel': '更新渠道：stable=稳定版，canary=金丝雀版',
  'update.auto': '自动检查并安装更新',
  'defaultThinkingLevel': '默认思考档位',
  'git.enabled': '启用 git 集成',
  'theme.dark': '深色主题',
  'theme.light': '浅色主题',
  'steeringMode': '转向（steering）模式',
  'compaction.enabled': '启用上下文压缩',
  'compaction.thresholdPercent': '触发压缩的上下文占用百分比',
  'prewalk.enabled': '启用 prewalk（首次编辑后切换到快/便宜模型）',
  'prewalk.auto': '自动触发 prewalk',
  'startup.quiet': '安静启动（减少启动输出）',
  'startup.showSplash': '显示启动 logo',
  'startup.checkUpdate': '启动时检查更新',
}

/** 取配置键的中文说明；未收录则回退到传入的英文说明（或键名本身）。 */
export function zhDesc(key: string, fallback?: string): string {
  return ZH_DESC[key] ?? fallback ?? key
}