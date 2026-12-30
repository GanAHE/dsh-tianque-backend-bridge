import test from 'node:test'
import assert from 'node:assert/strict'
import { matchPermissionOption } from '../lib/types/host/backend/permission-match.js'

const options = [
  { id: 'a', name: 'Allow', kind: 'allow_once' },
  { id: 'r', name: 'Reject', kind: 'reject_once' },
]

test('reject decisions map onto reject options', () => {
  const option = matchPermissionOption(options, { kind: 'reject', scope: 'once' })
  assert.equal(option.id, 'r')
})

test('reject falls back to any same-family option when the exact kind is missing', () => {
  const option = matchPermissionOption(
    [{ id: 'ra', name: 'Always reject', kind: 'reject_always' }],
    { kind: 'reject', scope: 'once' },
  )
  assert.equal(option.id, 'ra')
})

test('allow decisions never fall back onto reject options', () => {
  const option = matchPermissionOption(
    [{ id: 'r', name: 'Reject', kind: 'reject_once' }],
    { kind: 'allow', scope: 'once' },
  )
  assert.equal(option, undefined)
})

test('cancel decisions return no option', () => {
  assert.equal(matchPermissionOption(options, { kind: 'cancel' }), undefined)
})

test('allow-always prefers the allow_always option', () => {
  const option = matchPermissionOption(
    [
      { id: 'a', name: 'Allow once', kind: 'allow_once' },
      { id: 'aa', name: 'Always allow', kind: 'allow_always' },
    ],
    { kind: 'allow', scope: 'always' },
  )
  assert.equal(option.id, 'aa')
})

test('single approval cannot fall back to a persistent grant', () => {
  assert.equal(matchPermissionOption([{ kind: 'allow_always', id: 'a' }], { kind: 'allow', scope: 'once' }), undefined)
})
