import test from 'node:test'
import assert from 'node:assert/strict'
import { applyRoleDrafts, joinRoleSelector, splitRoleSelector } from '../lib/types/shared/omp-roles.js'

test('splits the effort suffix OMP stores inside modelRoles values', () => {
  assert.deepEqual(splitRoleSelector('laptop/deepseek-v4.1-flash-1017:max'), {
    model: 'laptop/deepseek-v4.1-flash-1017',
    effort: 'max',
  })
  assert.deepEqual(splitRoleSelector('tianquecloud/mimo-v2.6-flash:high'), {
    model: 'tianquecloud/mimo-v2.6-flash',
    effort: 'high',
  })
  assert.deepEqual(splitRoleSelector('laptop/glm-5.3'), { model: 'laptop/glm-5.3' })
  assert.deepEqual(splitRoleSelector(''), { model: '' })
})

test('keeps literal model ids ending in :max intact when the model exists', () => {
  const known = new Set(['provider/glm-4.7:max'])
  assert.deepEqual(splitRoleSelector('provider/glm-4.7:max', known), { model: 'provider/glm-4.7:max' })
  // Same text with the suffix on an otherwise different selector is a real effort.
  assert.deepEqual(splitRoleSelector('provider/other:max', known), { model: 'provider/other', effort: 'max' })
})

test('recognizes OMP thinking suffixes incl. off/inherit/auto and unambiguous abbreviations', () => {
  assert.deepEqual(splitRoleSelector('p/m:off'), { model: 'p/m', effort: 'off' })
  assert.deepEqual(splitRoleSelector('p/m:inherit'), { model: 'p/m', effort: 'inherit' })
  assert.deepEqual(splitRoleSelector('p/m:auto'), { model: 'p/m', effort: 'auto' })
  assert.deepEqual(splitRoleSelector('p/m:xhi'), { model: 'p/m', effort: 'xhi' })
  assert.deepEqual(splitRoleSelector('p/m:not-a-level'), { model: 'p/m:not-a-level' })
})

test('joins model and effort back into a single OMP selector string', () => {
  assert.equal(joinRoleSelector('laptop/deepseek-v4.1-flash-1017', 'max'), 'laptop/deepseek-v4.1-flash-1017:max')
  assert.equal(joinRoleSelector('laptop/deepseek-v4.1-flash-1017', ''), 'laptop/deepseek-v4.1-flash-1017')
  assert.equal(joinRoleSelector('laptop/deepseek-v4.1-flash-1017', undefined), 'laptop/deepseek-v4.1-flash-1017')
  assert.equal(joinRoleSelector('', 'high'), '')
})

test('role drafts are written into modelRoles without touching roles outside the page', () => {
  const roles = {
    default: 'old/default:high',
    reasoning: 'laptop/deepseek-v4.1-flash-1017',
    vision: 'laptop/qwen3.8-max',
    fast: 'laptop/deepseek-v4.1-flash-1017',
    judge: 'tianquecloud/deepseek-flash:max',
    advisor: 'laptop/deepseek-v4.1-flash-1017:max',
  }
  const models = {
    default: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k',
    reasoning: 'laptop/deepseek-v4.1-flash-1017',
    vision: '',
    fast: 'laptop/deepseek-v4.1-flash-1017',
  }
  const efforts = { default: '', reasoning: 'max', vision: '', fast: 'high' }

  const next = applyRoleDrafts(roles, models, efforts, ['default', 'reasoning', 'vision', 'fast'])
  assert.deepEqual(next, {
    default: 'tianque-local-ai/qwen4-35b-a3b-abliterated-df2-256k',
    reasoning: 'laptop/deepseek-v4.1-flash-1017:max',
    fast: 'laptop/deepseek-v4.1-flash-1017:high',
    judge: 'tianquecloud/deepseek-flash:max',
    advisor: 'laptop/deepseek-v4.1-flash-1017:max',
  })
  assert.equal('modelRoleEfforts' in next, false, 'effort is never written as a separate config key')
})

test('round-trips existing role values without inventing a dirty draft', () => {
  const roles = {
    default: 'laptop/deepseek-v4.1-flash-1017:max',
    reasoning: 'p/m:min',
    vision: 'provider/literal-id:max',
    fast: 'fast/model',
  }
  const known = new Set(['laptop/deepseek-v4.1-flash-1017', 'p/m', 'provider/literal-id:max'])
  const models = {}
  const efforts = {}
  for (const [key, value] of Object.entries(roles)) {
    const parsed = splitRoleSelector(value, known)
    models[key] = parsed.model
    efforts[key] = parsed.effort ?? ''
  }
  assert.deepEqual(models, {
    default: 'laptop/deepseek-v4.1-flash-1017',
    reasoning: 'p/m',
    vision: 'provider/literal-id:max',
    fast: 'fast/model',
  })
  assert.deepEqual(efforts, { default: 'max', reasoning: 'min', vision: '', fast: '' })
  assert.deepEqual(applyRoleDrafts(roles, models, efforts, ['default', 'reasoning', 'vision', 'fast']), roles)
})
