import test from 'node:test'
import assert from 'node:assert/strict'
import { AcpBackendProvider } from '../lib/types/host/backends/acp-provider.js'

const select = (id, currentValue, values) => ({
  id,
  type: 'select',
  currentValue,
  options: values.map(value => ({ value, name: value })),
})

const options = (efforts = ['default']) => [
  select('model', 'laptop/model-a', ['laptop/model-a', 'laptop/model-b']),
  select('effort', efforts[0], efforts),
  select('mode', 'build', ['build', 'plan']),
]

function providerWith (request) {
  const acp = new AcpBackendProvider({ cwd: process.cwd() })
  acp.session = { id: 'ses_test', backend: 'opencode', model: 'laptop/model-a', thinking: 'default', planMode: false }
  acp.connection = { agent: { request } }
  acp.configOptions = options()
  return acp
}

test('an unsupported effort falls back to the backend current level instead of failing the turn', async () => {
  const calls = []
  const acp = providerWith(async (_method, params) => {
    calls.push(params.configId)
    if (params.configId === 'effort' && params.value === 'max') throw new Error('Invalid params: effort not found: max')
    return { configOptions: acp.configOptions }
  })

  await acp.setThinking('max')

  assert.equal(acp.session.thinking, 'default')
  assert.deepEqual(calls, ['effort', 'model', 'effort'])
})

test('the model refresh recovers an effort list that was stale after a resume', async () => {
  let refreshed = false
  const acp = providerWith(async (_method, params) => {
    if (params.configId === 'effort') {
      if (!refreshed) throw new Error('Invalid params: effort not found: max')
      return { configOptions: options(['max', 'default']) }
    }
    refreshed = true
    return { configOptions: options(['max', 'default']) }
  })

  await acp.setThinking('max')

  assert.equal(acp.session.thinking, 'max')
})

test('an agent without an effort option does not claim an unconfirmed level', async () => {
  const acp = providerWith(async () => ({ configOptions: [select('model', 'laptop/model-a', ['laptop/model-a'])] }))
  acp.configOptions = [select('model', 'laptop/model-a', ['laptop/model-a'])]

  await acp.setThinking('max')

  assert.equal(acp.session.thinking, '')
})

test('a rejected mode keeps the previous mode and stops the turn', async () => {
  const acp = providerWith(async (_method, params) => {
    if (params.configId === 'mode') throw new Error('Invalid params: mode not found: plan')
    return { configOptions: acp.configOptions }
  })

  await assert.rejects(acp.setPlanMode(true), /模式切换失败/)

  assert.equal(acp.session.planMode, false)
})