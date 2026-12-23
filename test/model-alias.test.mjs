import test from 'node:test'
import assert from 'node:assert/strict'
import { healModelSelector, isKnownModelSelector } from '../lib/types/host/backend/model-alias.js'

const catalog = [
  { id: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k', provider: 'tianque-local-ai' },
  { id: 'tianque-local-ai/qwen4-35b-a3b-abliterated-ud-iq4-xs-df2-256k', provider: 'tianque-local-ai' },
  { id: 'laptop/deepseek-v4.1-flash-1017', provider: 'laptop' },
  { id: 'tianquecloud/deepseek-flash', provider: 'tianquecloud' },
]

test('an intact selector is returned unchanged', () => {
  assert.equal(healModelSelector('laptop/deepseek-v4.1-flash-1017', catalog), 'laptop/deepseek-v4.1-flash-1017')
  assert.equal(isKnownModelSelector('laptop/deepseek-v4.1-flash-1017', catalog), true)
})

test('a selector whose provider was renamed is mapped to its unique bare-id match', () => {
  assert.equal(
    healModelSelector('AIFramware/qwen4-35b-a3b-abliterated-df2-256k', catalog),
    'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k',
  )
  assert.equal(isKnownModelSelector('AIFramware/qwen4-35b-a3b-abliterated-df2-256k', catalog), false)
})

test('a known provider with a missing model is left alone so the backend reports it', () => {
  // provider 仍存在：同名 id 在别的渠道不能用，不能猜。
  assert.equal(healModelSelector('laptop/qwen4-35b-a3b-abliterated-df2-256k', catalog), 'laptop/qwen4-35b-a3b-abliterated-df2-256k')
})

test('multiple candidates or no catalog keep the original selector', () => {
  const ambiguous = [
    { id: 'a/dup', provider: 'a' },
    { id: 'b/dup', provider: 'b' },
  ]
  assert.equal(healModelSelector('gone/dup', ambiguous), 'gone/dup')
  assert.equal(healModelSelector('gone/missing', catalog), 'gone/missing')
  assert.equal(healModelSelector('gone/x', []), 'gone/x')
  assert.equal(healModelSelector('', catalog), '')
  assert.equal(healModelSelector('no-slash', catalog), 'no-slash')
})

test('a bare-ish selector that is itself a known id is not rewritten', () => {
  const flat = [{ id: 'deepseek-v4-flash', provider: 'gateway' }]
  assert.equal(healModelSelector('deepseek-v4-flash', flat), 'deepseek-v4-flash')
})
