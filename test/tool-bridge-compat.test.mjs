import test from 'node:test'
import assert from 'node:assert/strict'
import { DshToolBridge } from '../lib/types/host/tools/dsh-tool-bridge.js'

const agent = { id: 'session-1' }
const schema = { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }

const agentsService = {
  get: id => (id === 'session-1' ? agent : undefined),
  withInitiator: (_agent, operation) => operation(),
}

/** DSH 0.2.3+：服务在 ctx.tools 上，executable(name, agent, toolSet)，条件工具先 resolve。 */
function modernCtx ({ onExecute, onResolve, onLookup } = {}) {
  const toolSet = { disposed: 0, dispose () { this.disposed += 1 } }
  return {
    tools: {
      executable (name, scope, resolved) {
        onLookup?.({ name, scope, resolved })
        return name === 'read' ? { name } : undefined
      },
      async resolve (context) {
        onResolve?.(context)
        return toolSet
      },
      async execute (input) {
        onExecute?.(input)
        return { results: [{ result: { content: [{ type: 'text', text: 'ok' }] } }] }
      },
    },
    toolSet,
    get: name => (name === 'agents' ? agentsService : undefined),
  }
}

/** DSH 0.2.2：只有 ctx.get('tools')，executable 两参，execute 没有 toolSet。 */
function legacyCtx ({ onExecute } = {}) {
  return {
    get: name => {
      if (name === 'agents') return agentsService
      if (name === 'tools') {
        return {
          executable: (toolName) => (toolName === 'read' ? { name: toolName } : undefined),
          async execute (input) {
            onExecute?.(input)
            return { results: [{ result: { content: [{ type: 'text', text: 'legacy-ok' }] } }] }
          },
        }
      }
      return undefined
    },
  }
}

const bridge = ctx => new DshToolBridge({ ctx, sessionId: 'session-1', allow: ['read'] })
const selection = { provider: 'tianque-opencode', model: 'laptop/deepseek-v4.1-flash-1017', reasoningEffort: 'max' }

test('new core: resolves a tool set per call and executes with it', async () => {
  let executed
  let resolved
  const ctx = modernCtx({ onExecute: input => { executed = input }, onResolve: context => { resolved = context } })
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)
  assert.equal(tool.hasTool('read'), true)

  const result = await tool.executeTool('read', { path: 'a' }, new AbortController().signal)

  assert.deepEqual(resolved.modelSelection, selection)
  assert.equal(executed.toolSet, ctx.toolSet)
  assert.equal(ctx.toolSet.disposed, 1, 'tool set is disposed after the batch')
  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, 'ok')
})

test('old core: still uses ctx.get(tools) with the two-argument lookup', async () => {
  let executed
  const ctx = legacyCtx({ onExecute: input => { executed = input } })
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)
  assert.equal(tool.hasTool('read'), true)

  const result = await tool.executeTool('read', {}, new AbortController().signal)

  assert.equal(executed.toolSet, undefined)
  assert.equal(result.content[0].text, 'legacy-ok')
})

test('a tools object without executable does not throw during schema sync', () => {
  const ctx = { get: name => (name === 'agents' ? agentsService : name === 'tools' ? {} : undefined) }
  const tool = bridge(ctx)
  assert.doesNotThrow(() => tool.updateSchemas(agent, [schema], selection))
  assert.equal(tool.hasTool('read'), false)
})

test('a missing tools service degrades to an error result instead of failing the turn', async () => {
  const ctx = { get: name => (name === 'agents' ? agentsService : undefined) }
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)
  const result = await tool.executeTool('read', {}, new AbortController().signal)
  assert.equal(result.isError, true)
})

test('a rejected tool set still executes the batch without admission', async () => {
  let executed
  const ctx = modernCtx({ onExecute: input => { executed = input } })
  ctx.tools.resolve = async () => { throw new Error('tool activation failed') }
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)

  const result = await tool.executeTool('read', {}, new AbortController().signal)

  assert.equal(executed.toolSet, undefined)
  assert.equal(result.isError, false)
})
test('a throwing ctx.tools guard (missing inject) falls back to ctx.get', async () => {
  const legacy = {
    executable: name => (name === 'read' ? { name } : undefined),
    async execute () {
      return { results: [{ result: { content: [{ type: 'text', text: 'via-get' }] } }] }
    },
  }
  const ctx = {
    get (name) {
      if (name === 'agents') return agentsService
      if (name === 'tools') return legacy
      return undefined
    },
  }
  Object.defineProperty(ctx, 'tools', { get () { throw new Error('cannot get property "tools" without inject') } })
  const tool = bridge(ctx)

  assert.doesNotThrow(() => tool.updateSchemas(agent, [schema], selection))
  const result = await tool.executeTool('read', {}, new AbortController().signal)
  assert.equal(result.content[0].text, 'via-get')
})

test('when both ctx.get and ctx.tools fail, the bridge degrades instead of throwing', async () => {
  const ctx = { get (name) { return name === 'agents' ? agentsService : undefined } }
  Object.defineProperty(ctx, 'tools', { get () { throw new Error('cannot get property "tools" without inject') } })
  const tool = bridge(ctx)

  assert.doesNotThrow(() => tool.updateSchemas(agent, [schema], selection))
  assert.equal(tool.hasTool('read'), false)
  const result = await tool.executeTool('read', {}, new AbortController().signal)
  assert.equal(result.isError, true)
})

// ---- 宿主工具声明（OMP 原生 host tools 通道）----

test('host tool declarations carry the dsh_ prefix and the original schema', () => {
  const ctx = modernCtx()
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)

  const definitions = tool.hostToolDefinitions()
  assert.equal(definitions.length, 1)
  assert.equal(definitions[0].name, 'dsh_read')
  assert.match(definitions[0].description, /DSH native tool "read"/)
  assert.deepEqual(definitions[0].parameters, schema.parameters)
})

test('the host tool signature changes with the tool set', () => {
  const ctx = modernCtx()
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)
  const first = tool.hostToolSignature()
  tool.updateSchemas(agent, [schema], selection)
  assert.equal(tool.hostToolSignature(), first, 'same tool set keeps the same signature')
  tool.updateSchemas(agent, [], selection)
  assert.notEqual(tool.hostToolSignature(), first, 'an emptied tool set changes the signature')
})

test('calling a host tool maps the prefixed name back to the DSH tool', async () => {
  const executed = []
  const ctx = modernCtx({ onExecute: input => { executed.push(input) } })
  const tool = bridge(ctx)
  tool.updateSchemas(agent, [schema], selection)

  const result = await tool.callHostTool('dsh_read', { path: 'a' }, new AbortController().signal)
  assert.equal(result.content[0].text, 'ok')
  assert.equal(result.isError, undefined)
  assert.equal(executed.length, 1)
  assert.equal(executed[0].calls[0].name, 'read', 'the DSH tool name has no prefix')
})
