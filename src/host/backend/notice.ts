import { boundContextSummary, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tianque-bridge-notice': { kind: 'tianque-bridge-notice'; form: 'notice'; summary: string }
  }
}

/** 一条桥接提示，随 pre-step 决定或 inject 进入消息流（与 model-switch notice 同通道）。 */
export function bridgeNotice(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'tianque-bridge-notice', form: 'notice', summary: boundContextSummary(text) },
  })
}
