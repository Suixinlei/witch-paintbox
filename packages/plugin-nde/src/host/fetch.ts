import type { RisuApi } from "../risuai";

/**
 * 引擎的 fetchImpl：所有 LLM 请求走宿主 nativeFetch（远程经宿主代理，无 CORS）。
 * POST 补全类请求走服务端保留结果机制（retainResult）：页面刷新不丢、重试不重复提交。
 */
export function makeFetchImpl(api: RisuApi): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const isCompletion = method === "POST";
    return api.nativeFetch(url, {
      ...init,
      retainResult: isCompletion,
      requestTimeoutMs: isCompletion ? 600000 : 45000,
    });
  };
}