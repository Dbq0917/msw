#!/usr/bin/env node
// Task acceptance harness for the MSW handler-rewrite lifecycle.
// Models the reported suite: temporary overrides (including two stacked
// rewrites of the same route), brand-new temporary routes, a single
// withdrawal, strict unhandled errors, residual layer count and the
// 500-request latency budget.
//
// Usage: node task-verify/acceptance.mjs [mode] [cases]
//   mode: reset (default) | restore | none
import { performance } from 'node:perf_hooks'
import { setupServer } from '../lib/node/index.js'
import { http, HttpResponse } from '../lib/http/index.js'

const mode = process.argv[2] || 'reset'
const CASES = Number(process.argv[3] || 30)
const REQUESTS = 500
const ORIGIN = 'http://mock-suite.local'
const USER_URL = `${ORIGIN}/api/user`
const ORDERS_URL = `${ORIGIN}/api/orders`

const results = []
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail })
  console.log(
    `${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`,
  )
}

async function getJson(url, init) {
  const response = await fetch(url, init)
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, body }
}

async function expectRequestRejects(label, url, init) {
  try {
    const response = await fetch(url, init)
    await response.text()
    check(
      label,
      false,
      `request unexpectedly succeeded with ${response.status}`,
    )
    return false
  } catch (error) {
    check(
      label,
      true,
      `${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 120)}`,
    )
    return true
  }
}

const baselineUserHandler = http.get(USER_URL, () =>
  HttpResponse.json({ env: 'baseline', service: 'user' }),
)
const baselineOrdersHandler = http.get(ORDERS_URL, () =>
  HttpResponse.json({ env: 'baseline', orders: [1, 2, 3] }),
)

const server = setupServer(baselineUserHandler, baselineOrdersHandler)
server.listen({ onUnhandledFrame: 'error' })

const initialLayerCount = server.listHandlers().length
console.log(`mode=${mode} cases=${CASES} initialHandlers=${initialLayerCount}`)

function withdraw() {
  if (mode === 'reset') server.resetHandlers()
  else if (mode === 'restore') server.restoreHandlers()
  // mode === 'none': simulate a cleanup that only looks successful
}

// ---------------------------------------------------------------------------
// Phase 1: per-case rewrite / withdrawal correctness
// ---------------------------------------------------------------------------
let maxResidualLayers = initialLayerCount
let firstFailure = null

for (let index = 1; index <= CASES; index += 1) {
  const stagingA = http.get(USER_URL, () =>
    HttpResponse.json({ env: `staging-${index}`, layer: 'a' }),
  )
  const stagingB = http.get(USER_URL, () =>
    HttpResponse.json({ env: `staging-${index}`, layer: 'b' }),
  )
  const ghostRoute = `${ORIGIN}/api/ghost-${index}`
  const ghostHandler = http.get(ghostRoute, () =>
    HttpResponse.json({ ghost: index }),
  )

  // Case body: rewrite the same interface twice (two stacked layers) and
  // add a brand-new temporary interface.
  server.use(stagingA)
  server.use(stagingB)
  server.use(ghostHandler)

  const duringUser = await getJson(USER_URL)
  check(
    `case ${index}: stacked override wins (top layer)`,
    duringUser.status === 200 &&
      duringUser.body?.env === `staging-${index}` &&
      duringUser.body?.layer === 'b',
    JSON.stringify(duringUser.body),
  )
  const duringGhost = await getJson(ghostRoute)
  check(
    `case ${index}: temporary route is served`,
    duringGhost.status === 200 && duringGhost.body?.ghost === index,
    JSON.stringify(duringGhost.body),
  )

  // The colleague's "restore" step: one withdrawal for the whole case.
  withdraw()

  const layersAfter = server.listHandlers().length
  maxResidualLayers = Math.max(maxResidualLayers, layersAfter)

  const restoredUser = await getJson(USER_URL)
  const userBackToBaseline =
    restoredUser.status === 200 && restoredUser.body?.env === 'baseline'
  check(
    `case ${index}: baseline interface returns after one withdrawal`,
    userBackToBaseline,
    `got ${restoredUser.status} ${JSON.stringify(restoredUser.body)}; layers=${layersAfter}`,
  )
  if (!userBackToBaseline && !firstFailure) firstFailure = `case ${index} user`

  const restoredOrders = await getJson(ORDERS_URL)
  check(
    `case ${index}: untouched baseline route still works`,
    restoredOrders.status === 200 && Array.isArray(restoredOrders.body?.orders),
    JSON.stringify(restoredOrders.body),
  )

  // The temporary route must be gone: hitting it must error.
  await expectRequestRejects(`case ${index}: removed route errors`, ghostRoute)

  // A route that has never existed in this process must also error.
  await expectRequestRejects(
    `case ${index}: never-seen route errors`,
    `${ORIGIN}/api/never-seen-${index}-${Math.random().toString(36).slice(2, 8)}`,
  )

  if (layersAfter > 20 && !firstFailure)
    firstFailure = `case ${index} layers=${layersAfter}`
}

check(
  'residual layer count stays within 20',
  maxResidualLayers <= 20,
  `max=${maxResidualLayers}`,
)
check(
  'residual layer count equals the fresh-process baseline',
  server.listHandlers().length === initialLayerCount,
  `now=${server.listHandlers().length} baseline=${initialLayerCount}`,
)

// ---------------------------------------------------------------------------
// Phase 2: 500-request latency budget
// ---------------------------------------------------------------------------
const BENCH_URL = `${ORIGIN}/api/bench`
server.resetHandlers(http.get(BENCH_URL, () => HttpResponse.json({ ok: true })))

async function measureRound(count) {
  // warmup
  for (let i = 0; i < 20; i += 1) {
    await getJson(BENCH_URL)
  }
  const start = performance.now()
  for (let i = 0; i < count; i += 1) {
    const response = await fetch(BENCH_URL)
    await response.text()
  }
  return performance.now() - start
}

const cleanRounds = []
for (let round = 0; round < 3; round += 1) {
  cleanRounds.push(await measureRound(REQUESTS))
}
const cleanMs = Math.min(...cleanRounds)

// Simulate a long suite whose cleanup left residual layers pressed on top
// (the reported 494 -> 662 ms degradation). Each leftover handler belongs to
// a route the benchmark endpoint does not match, so every request scans them.
const RESIDUAL = 40
for (let i = 0; i < RESIDUAL; i += 1) {
  server.use(
    http.get(`${ORIGIN}/api/leftover-${i}`, () =>
      HttpResponse.json({ leftover: i }),
    ),
  )
}
const dirtyRounds = []
for (let round = 0; round < 3; round += 1) {
  dirtyRounds.push(await measureRound(REQUESTS))
}
const dirtyMs = Math.min(...dirtyRounds)
console.log(
  `benchmark clean=${cleanMs.toFixed(1)}ms rounds=[${cleanRounds.map((n) => n.toFixed(0)).join(', ')}]`,
)
console.log(
  `benchmark dirty(${RESIDUAL} residual layers)=${dirtyMs.toFixed(1)}ms rounds=[${dirtyRounds.map((n) => n.toFixed(0)).join(', ')}]`,
)

// The required withdrawal must collapse the residual layers again.
server.resetHandlers()
server.use(http.get(BENCH_URL, () => HttpResponse.json({ ok: true })))
const restoredRounds = []
for (let round = 0; round < 3; round += 1) {
  restoredRounds.push(await measureRound(REQUESTS))
}
const restoredMs = Math.min(...restoredRounds)
const restoredLayers = server.listHandlers().length
console.log(
  `benchmark restored=${restoredMs.toFixed(1)}ms layers=${restoredLayers} rounds=[${restoredRounds.map((n) => n.toFixed(0)).join(', ')}]`,
)

check(
  '500 requests after cleanup are within 520ms',
  restoredMs <= 520,
  `${restoredMs.toFixed(1)}ms`,
)
check(
  '500 requests after cleanup are within 10% of the clean baseline',
  restoredMs <= cleanMs * 1.1,
  `restored=${restoredMs.toFixed(1)} clean=${cleanMs.toFixed(1)} budget=${(cleanMs * 1.1).toFixed(1)}`,
)
check(
  'clean benchmark itself is within the 494ms reference ballpark',
  cleanMs <= 520,
  `${cleanMs.toFixed(1)}ms`,
)

server.close()

const failed = results.filter((entry) => !entry.ok)
console.log(
  `\nSUMMARY ${results.length - failed.length}/${results.length} checks passed`,
)
if (failed.length > 0) {
  console.log(`FAILED: ${failed.map((entry) => entry.name).join(' | ')}`)
  process.exit(1)
}
console.log('ACCEPTANCE OK')
