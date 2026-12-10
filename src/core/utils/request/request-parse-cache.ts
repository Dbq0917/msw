import { getAllRequestCookies } from './get-request-cookies'

interface RequestParseContext {
  url: URL
  cookies: Record<string, string>
}

/**
 * Parsed request data shared by every handler inspected during a single
 * request lookup. The handler scan visits a whole stack of handlers for the
 * same request; parsing the URL and the cookies independently for each
 * handler turned long handler stacks (e.g. a long suite with temporary
 * rewrites that were not withdrawn) into a linear per-request cost.
 *
 * The cache is keyed by the request instance and held in a WeakMap so the
 * entry is released together with the request once the resolution settles.
 */
const requestParseContexts = new WeakMap<Request, RequestParseContext>()

function getRequestParseContext(request: Request): RequestParseContext {
  let context = requestParseContexts.get(request)

  if (context == null) {
    context = {
      url: new URL(request.url),
      cookies: getAllRequestCookies(request),
    }
    requestParseContexts.set(request, context)
  }

  return context
}

export function getCachedRequestUrl(request: Request): URL {
  return getRequestParseContext(request).url
}

export function getCachedRequestCookies(
  request: Request,
): Record<string, string> {
  return getRequestParseContext(request).cookies
}
