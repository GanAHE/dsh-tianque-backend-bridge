import { existsSync, statSync } from 'node:fs'

/**
 * 把后端回复正文里的绝对文件路径改写成 DSH 原生可点击的 markdown 链接。
 *
 * 背景：DSH 前端不会把裸路径自动变成链接 —— dsh-client-ui-primitives 的 markdown
 * 渲染器只把显式 markdown 链接 `[文本](</绝对路径>)` 渲染成可点击 anchor；而
 * dsh-client-ui-chat 的 assistant 块在 block-end 时用 block-end 携带的 ContentBlock
 * 整体替换流式累积的文本，dsh-llm 的 assembler 也按 block-end 持久化消息。因此宿主
 * 侧只需在 block-end 的文本上做一次性改写，最终消息与会话历史就都带上可点击链接。
 *
 * 保守策略（避免误伤）：
 * - 只对磁盘上真实存在的路径加链接（existsSync 兜底，挡掉 URL 片段、日期、比例等假阳性）。
 * - 围栏代码块、已有 markdown 链接、<...> 自动链接原样保留。
 * - 行内代码若内容整段就是一条真实存在的绝对路径（模型常用反引号包路径），
 *   同样改写成可点击链接；其余行内代码原样保留。
 * - 路径结尾的标点保留在链接之外。
 */

/**
 * 绝对路径候选：Windows 盘符路径（D:/foo 或 D:\foo）与 POSIX 绝对路径（/foo/bar）。
 * 分支各自的 lookbehind 防止截进 URL 尾部或词内片段：
 * - 盘符分支：前面不能紧跟字母/数字/斜杠（挡掉 http://D:/… 之类）。
 * - POSIX 分支：前面不能紧跟字母/数字/冒号/斜杠（挡掉 https://host/path 的 /path）。
 */
const ANY_PATH = /(?:(?<![A-Za-z0-9/])[A-Za-z]:[\\/][A-Za-z0-9._~\\/-]+|(?<![A-Za-z0-9:/])\/[A-Za-z0-9._~\\/-]+)/g

const FENCED_CODE = /```[^\n]*\n[\s\S]*?```|```[^\n]*```/g
const INLINE_CODE = /`[^`\n]+`/g
const WHOLE_PATH_CODE = /^`([A-Za-z]:[\\/][^`\n]+|\/[^`\n]+)`$/
const MARKDOWN_LINK = /!?\[[^\]]*\]\([^)]*\)/g
const ANGLE_LINK = /<[^<>\s]+>/g

/**
 * 把 text 里的绝对文件路径替换为 `[路径](</路径>)`。非路径文本原样返回。
 */
export function linkifyFilePaths(text: string): string {
  const protectedRanges: Array<{ start: number; end: number; codePath?: string }> = []
  for (const pattern of [FENCED_CODE, INLINE_CODE, MARKDOWN_LINK, ANGLE_LINK]) {
    for (const match of text.matchAll(pattern)) {
      if (match.index === undefined) continue
      const whole = pattern === INLINE_CODE ? WHOLE_PATH_CODE.exec(match[0]) : null
      const inner = whole?.[1]
      protectedRanges.push({
        start: match.index,
        end: match.index + match[0].length,
        ...(inner !== undefined && existsSync(inner) ? { codePath: inner } : {}),
      })
    }
  }
  protectedRanges.sort((a, b) => a.start - b.start)

  let out = ''
  let cursor = 0
  for (const range of protectedRanges) {
    if (range.start < cursor) continue // 嵌套/重叠区域：保留先出现的外层区域
    out += linkifyPlainText(text.slice(cursor, range.start))
    out += range.codePath !== undefined ? toLink(range.codePath) : text.slice(range.start, range.end)
    cursor = range.end
  }
  return out + linkifyPlainText(text.slice(cursor))
}

function linkifyPlainText(text: string): string {
  return text.replace(ANY_PATH, raw => toLink(raw))
}

/** 只认磁盘上真实存在的普通文件：目录根（如 `/`、`//`、`C:\\`）不能被当成文件链接或卡片。 */
export function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function toLink(raw: string): string {
  // 句尾标点（如 "见 D:/x/y.html。"）不算路径的一部分，留在链接之外。
  const trailing = /[.,;:!?]+$/.exec(raw)?.[0] ?? ''
  const trimmed = trailing === '' ? raw : raw.slice(0, raw.length - trailing.length)
  if (trimmed === '' || !isExistingFile(trimmed)) return raw
  // 反斜杠统一成正斜杠：DSH 的链接目标与文件卡片对正斜杠路径兼容性最好。
  const target = trimmed.replace(/\\/g, '/')
  return `[${target}](<${target}>)${trailing}`
}