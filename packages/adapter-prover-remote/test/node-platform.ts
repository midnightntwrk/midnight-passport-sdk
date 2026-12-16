import { fetchHttp, type HttpRequest, type Platform } from '@passport-internal/core';
import { createStubPlatform } from '@passport-internal/dev';

export interface Recording {
  /** With no `authorization` header. */
  readonly requests: HttpRequest[];
  /** The size of each request: the URL, the headers, the body, and an allowance for the rest. */
  readonly sizes: number[];
}

// The request line and the headers that fetch adds.
const OVERHEAD_BYTES = 256;

/** A fetch platform for tests that records each request. */
export function nodePlatform(): Platform & Recording {
  const requests: HttpRequest[] = [];
  const sizes: number[] = [];
  return {
    ...createStubPlatform(),
    requests,
    sizes,
    http(request) {
      const headers = Object.entries(request.headers ?? {});
      requests.push({
        ...request,
        headers: Object.fromEntries(headers.filter(([name]) => name !== 'authorization')),
      });
      sizes.push(
        OVERHEAD_BYTES +
          request.url.length +
          headers.reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0) +
          (request.body?.length ?? 0),
      );
      return fetchHttp(request);
    },
  };
}
