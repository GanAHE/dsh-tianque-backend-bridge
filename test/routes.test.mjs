import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DESIGN_ROUTES,
  LEGACY_ALIASES,
  backendOfProvider,
  canonicalBackendId,
  designRouteOf,
} from '../lib/types/shared/routes.js'

test('every legacy alias maps to the same backend as its design route', () => {
  for (const [alias, backend] of Object.entries(LEGACY_ALIASES)) {
    assert.equal(backendOfProvider(alias), backend)
    assert.equal(backendOfProvider(`tianque-${alias.slice('cli-'.length)}`), backend)
  }
})

test('unknown providers resolve to undefined, never to dsh', () => {
  assert.equal(backendOfProvider('deepseek'), undefined)
  assert.equal(backendOfProvider('cli-unknown'), undefined)
  assert.equal(backendOfProvider(undefined), undefined)
})

test('canonicalBackendId accepts keys, design routes, and aliases', () => {
  assert.equal(canonicalBackendId('omp'), 'omp')
  assert.equal(canonicalBackendId('dsh'), 'dsh')
  assert.equal(canonicalBackendId('tianque-pi'), 'pi')
  assert.equal(canonicalBackendId('cli-pi'), 'pi')
  assert.equal(canonicalBackendId('whatever'), undefined)
})

test('designRouteOf round-trips every design route', () => {
  for (const [route, backend] of Object.entries(DESIGN_ROUTES)) {
    assert.equal(backendOfProvider(route), backend)
    assert.equal(designRouteOf(backend), route)
  }
})
