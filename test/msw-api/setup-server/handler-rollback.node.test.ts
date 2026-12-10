// @vitest-environment node
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'

const ORIGIN = 'http://handler-rollback.local'
const USER_URL = `${ORIGIN}/api/user`
const ORDERS_URL = `${ORIGIN}/api/orders`

const server = setupServer(
  http.get(USER_URL, () => {
    return HttpResponse.json({ env: 'baseline', service: 'user' })
  }),
  http.get(ORDERS_URL, () => {
    return HttpResponse.json({ env: 'baseline', orders: [1, 2, 3] })
  }),
)

beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  server.listen({ onUnhandledFrame: 'error' })
})

afterEach(() => {
  // The single withdrawal every test case relies on: drop every runtime
  // rewrite and return to the handlers given to `setupServer`.
  server.resetHandlers()
  vi.clearAllMocks()
})

afterAll(() => {
  server.close()
  vi.restoreAllMocks()
})

test('one reset collapses two stacked rewrites of the same interface back to the baseline', async () => {
  // Two separate rewrites of the same interface: the second one is
  // prepended on top of the first layer.
  server.use(
    http.get(USER_URL, () => {
      return HttpResponse.json({ env: 'staging', layer: 'first' })
    }),
  )
  server.use(
    http.get(USER_URL, () => {
      return HttpResponse.json({ env: 'staging', layer: 'second' })
    }),
  )

  const overridden = await fetch(USER_URL).then((response) => response.json())
  expect(overridden).toEqual({ env: 'staging', layer: 'second' })
  expect(server.listHandlers()).toHaveLength(4)

  server.resetHandlers()

  const restored = await fetch(USER_URL).then((response) => response.json())
  expect(restored).toEqual({ env: 'baseline', service: 'user' })
  expect(server.listHandlers()).toHaveLength(2)
})

test('removes a temporarily added interface so it errors after withdrawal', async () => {
  const temporaryUrl = `${ORIGIN}/api/temporary-route`
  server.use(
    http.get(temporaryUrl, () => {
      return HttpResponse.json({ existed: true })
    }),
  )

  await expect(
    fetch(temporaryUrl).then((response) => response.json()),
  ).resolves.toEqual({
    existed: true,
  })

  server.resetHandlers()

  await expect(fetch(temporaryUrl)).rejects.toThrow()

  // A route that has never existed in this process must error as well.
  const neverSeenUrl = `${ORIGIN}/api/never-seen-${Math.random().toString(36).slice(2)}`
  await expect(fetch(neverSeenUrl)).rejects.toThrow()

  // The untouched baseline interface keeps working.
  await expect(
    fetch(ORDERS_URL).then((response) => response.json()),
  ).resolves.toEqual({
    env: 'baseline',
    orders: [1, 2, 3],
  })
})

test('keeps the residual handler layer count at the baseline across a long suite', async () => {
  const CYCLES = 40
  let maxResidualLayers = server.listHandlers().length

  for (let cycle = 0; cycle < CYCLES; cycle += 1) {
    server.use(
      http.get(USER_URL, () =>
        HttpResponse.json({ env: `staging-${cycle}`, layer: 'a' }),
      ),
    )
    server.use(
      http.get(USER_URL, () =>
        HttpResponse.json({ env: `staging-${cycle}`, layer: 'b' }),
      ),
    )
    server.use(
      http.get(`${ORIGIN}/api/case-${cycle}`, () =>
        HttpResponse.json({ case: cycle }),
      ),
    )

    const overridden = await fetch(USER_URL).then((response) => response.json())
    expect(overridden).toEqual({ env: `staging-${cycle}`, layer: 'b' })

    const temporary = await fetch(`${ORIGIN}/api/case-${cycle}`).then(
      (response) => response.json(),
    )
    expect(temporary).toEqual({ case: cycle })

    server.resetHandlers()

    const layersAfterReset = server.listHandlers().length
    maxResidualLayers = Math.max(maxResidualLayers, layersAfterReset)
    expect(layersAfterReset).toBe(2)

    const baseline = await fetch(USER_URL).then((response) => response.json())
    expect(baseline).toEqual({ env: 'baseline', service: 'user' })

    await expect(fetch(`${ORIGIN}/api/case-${cycle}`)).rejects.toThrow()
  }

  expect(maxResidualLayers).toBe(2)
  expect(maxResidualLayers).toBeLessThan(20)
})

test('restores the baseline identically regardless of the case execution order', async () => {
  const actions = [
    async (index: number) => {
      server.use(
        http.get(USER_URL, () => HttpResponse.json({ env: 'order-a', index })),
      )
    },
    async (index: number) => {
      server.use(
        http.get(`${ORIGIN}/api/order-route-${index}`, () =>
          HttpResponse.json({ index }),
        ),
      )
    },
    async (index: number) => {
      server.use(
        http.get(USER_URL, () => HttpResponse.json({ env: 'order-b', index })),
      )
    },
  ]

  // A deterministic shuffled execution order (reverse + interleaved) so the
  // result cannot depend on which rewrite was registered first.
  const order = [2, 0, 1, 2, 1, 0]

  for (const actionIndex of order) {
    await actions[actionIndex](actionIndex)

    const response = await fetch(USER_URL)
    expect(response.status).toBe(200)

    server.resetHandlers()

    const restored = await fetch(USER_URL).then((response) => response.json())
    expect(restored).toEqual({ env: 'baseline', service: 'user' })
    expect(server.listHandlers()).toHaveLength(2)
  }
})
