# Handler rewrite cleanup verification

Reproduces and verifies the reported suite-level failure: temporary
`server.use()` rewrites (including two stacked rewrites of the same route
and brand-new temporary routes) must be fully retracted by one withdrawal,
with the handler layer count returning to the `setupServer()` baseline and the
500-request latency staying within budget.

## The lifecycle distinction

MSW has two cleanup operations with different contracts:

- `server.resetHandlers()` — the withdrawal for temporary rewrites. With no
  arguments it restores exactly the handlers passed to `setupServer()`: every
  runtime `use()` layer is removed, handlers that left are disposed/reset, and
  routes added at runtime stop matching (an unknown route then hits the
  `onUnhandledFrame: 'error'` strategy and the request rejects).
- `server.restoreHandlers()` — only re-arms exhausted `{ once: true }` handlers
  and generator resolvers. It deliberately keeps the registered handler stack
  (covered by `test/msw-api/setup-server/restore-handlers.node.test.ts`).

The reported symptoms (next case still receives the staging response, a
second rewrite leaves a layer behind, a removed route still answers, layer
count growing with the suite) are exactly what `acceptance.mjs` reproduces
when the cleanup step calls `restoreHandlers()` only:

```sh
node task-verify/acceptance.mjs restore 30   # exits 1: the leaky cleanup
node task-verify/acceptance.mjs reset 30     # exits 0: one full withdrawal
```

## Run the acceptance + benchmark

The scripts import the built package (`lib/`), so build first:

```sh
pnpm build
pnpm verify:cleanup
# or individually:
node task-verify/acceptance.mjs reset 30
node task-verify/bench.mjs
```

`acceptance.mjs` asserts, for every case: the stacked override wins while
active; the baseline interface is served after one withdrawal; untouched
baseline routes still work; the removed route and a never-seen route both
reject; the residual layer count is equal to the fresh-process baseline and
under 20; and 500 requests after cleanup are within 520 ms and within 10%
of the clean baseline.

`bench.mjs` measures the 500-request cost at several residual stack depths,
runs 200 `use()`/`reset()` cycles and asserts the layer bound and latency
budget. Representative numbers on the verification machine (shared with
parallel jobs, so absolute timings vary): clean median ~244 ms, post-cleanup
median ~248 ms against the 520 ms budget, and `listHandlers().length` back to
the single benchmark baseline after every cycle.

## Regression test

`test/msw-api/setup-server/handler-rollback.node.test.ts` encodes the same
contract in the Vitest `node` project, including a 40-cycle layer-count
invariant and a deterministic shuffled execution order:

```sh
pnpm vitest run --project=node test/msw-api/setup-server/handler-rollback.node.test.ts
```

## Source changes

- `src/core/experimental/handlers-controller.ts`: the no-arg reset and initial
  state now use detached copies of the kind buckets so the active handler map
  can never alias the immutable baseline snapshot; one `resetHandlers()` is
  the single atomic collapse of every runtime layer.
- `src/core/utils/request/request-parse-cache.ts` (+ `HttpHandler` and
  `GraphQLHandler`): the parsed `URL` and cookies for a request are computed
  once and shared across the whole handler scan via a request-keyed
  `WeakMap`, removing the per-layer parse cost that made long suites slower as
  residual layers accumulated.
