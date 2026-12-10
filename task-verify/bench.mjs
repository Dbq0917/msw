#!/usr/bin/env node
// Deterministic latency / layer-bound benchmark for the handler rewrite
// lifecycle described in the task:
//   - 500 requests through the baseline endpoint,
//   - residual-layer scan cost at several stack depths,
//   - a long suite of use()/reset() cycles proving layers stay bounded,
//   - the acceptance budget: restored 500-request time <= 520ms and
//     <= 110% of the clean (fresh-process) time; residual layers < 20.
import { performance } from 'node:perf_hooks'
import { setupServer } from '../lib/node/index.js'
import { http, HttpResponse } from '../lib/http/index.js'

const REQUESTS = 500
const ROUNDS = 5
const ORIGIN = 'http://bench.local'
const TARGET = `${ORIGIN}/api/items`
const BASELINE_LAYERS = 1

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  const min = sorted[0]
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  return { min, median, mean }
}

async function time500(serverUrl) {
  // Warm up JIT and connection/interceptor paths.
  for (let i = 0; i < 25; i += 1) {
    const response = await fetch(serverUrl)
    await response.body?.cancel?.()
  }
  const samples = []
  for (let round = 0; round < ROUNDS; round += 1) {
    const start = performance.now()
    for (let i = 0; i < REQUESTS; i += 1) {
      const response = await fetch(serverUrl)
      await response.text()
    }
    samples.push(performance.now() - start)
  }
  return stats(samples)
}

function leftoverHandlers(depth) {
  return Array.from({ length: depth }, (_, index) =>
    http.get(`${ORIGIN}/api/legacy-${index}/:id`, () =>
      HttpResponse.json({ legacy: index }),
    ),
  )
}

const server = setupServer(
  http.get(TARGET, () =>
    HttpResponse.json({ items: [{ id: 1 }, { id: 2 }], ok: true }),
  ),
)
server.listen({ onUnhandledFrame: 'error' })

const clean = await time500(TARGET)
console.log(
  `clean (fresh process, ${server.listHandlers().length} layer): ` +
    `min=${clean.min.toFixed(1)}ms median=${clean.median.toFixed(1)}ms mean=${clean.mean.toFixed(1)}ms`,
)

const curve = []
for (const depth of [5, 20, 40, 80]) {
  server.use(...leftoverHandlers(depth))
  const result = await time500(TARGET)
  curve.push({ depth, ...result })
  console.log(
    `residual depth=${String(depth).padStart(2)}: ` +
      `min=${result.min.toFixed(1)}ms median=${result.median.toFixed(1)}ms`,
  )
}

// Long suite: each case stacks two rewrites of the target plus one new route,
// then a single full withdrawal. Layer count must return to baseline every time.
const CYCLES = 200
let maxLayersAfterWithdraw = BASELINE_LAYERS
for (let cycle = 0; cycle < CYCLES; cycle += 1) {
  server.use(
    http.get(TARGET, () => HttpResponse.json({ env: `a-${cycle}` })),
    http.get(TARGET, () => HttpResponse.json({ env: `b-${cycle}` })),
    http.get(`${ORIGIN}/api/temp-${cycle}`, () =>
      HttpResponse.json({ temp: cycle }),
    ),
  )
  server.resetHandlers(
    http.get(TARGET, () =>
      HttpResponse.json({ items: [{ id: 1 }, { id: 2 }], ok: true }),
    ),
  )
  maxLayersAfterWithdraw = Math.max(
    maxLayersAfterWithdraw,
    server.listHandlers().length,
  )
}

const restored = await time500(TARGET)
const restoredLayers = server.listHandlers().length
console.log(
  `after ${CYCLES} use/reset cycles: layers=${restoredLayers} ` +
    `maxAfterWithdraw=${maxLayersAfterWithdraw}`,
)
console.log(
  `restored 500 requests: min=${restored.min.toFixed(1)}ms ` +
    `median=${restored.median.toFixed(1)}ms mean=${restored.mean.toFixed(1)}ms`,
)

// Functional spot-check after the long cycle.
const response = await fetch(TARGET)
const body = await response.json()
console.log('post-cycle baseline body:', JSON.stringify(body))
let ghostRejected = false
try {
  await fetch(`${ORIGIN}/api/temp-${CYCLES - 1}`)
} catch {
  ghostRejected = true
}
console.log('last temporary route errors after withdrawal:', ghostRejected)

server.close()

const budgetAbsolute = 520
const budgetRelative = clean.median * 1.1
const budget = Math.min(budgetAbsolute, budgetRelative)
const failures = []
if (restored.median > budgetAbsolute) {
  failures.push(`restored median ${restored.median.toFixed(1)}ms > 520ms`)
}
if (restored.median > clean.median * 1.1) {
  failures.push(
    `restored median ${restored.median.toFixed(1)}ms > clean*1.1 ${(clean.median * 1.1).toFixed(1)}ms`,
  )
}
if (maxLayersAfterWithdraw >= 20) {
  failures.push(`residual layers ${maxLayersAfterWithdraw} >= 20`)
}
if (restoredLayers !== BASELINE_LAYERS) {
  failures.push(`final layers ${restoredLayers} != baseline ${BASELINE_LAYERS}`)
}
if (!ghostRejected) {
  failures.push('temporary route still reachable after withdrawal')
}

console.log(
  `\nbudget: absolute<=${budgetAbsolute}ms, relative<=${budgetRelative.toFixed(1)}ms (clean median ${clean.median.toFixed(1)}ms)`,
)
if (failures.length > 0) {
  console.log('BENCH FAIL:\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('BENCH OK')
