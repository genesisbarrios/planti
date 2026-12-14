/**
 * Minimal client for Tavily's Search API. Server-only by usage: it needs the
 * Tavily API key, which is never sent to the browser.
 */

/**
 * Horticultural sources Planti trusts: university extension services,
 * botanical gardens and horticultural societies. Searches are restricted to
 * these so the model never sees forum posts or shop copy as evidence.
 */
export const TRUSTED_DOMAINS = [
  "rhs.org.uk",
  "missouribotanicalgarden.org",
  "kew.org",
  "chicagobotanic.org",
  "bbg.org",
  "extension.umn.edu",
  "extension.psu.edu",
  "hort.extension.wisc.edu",
  "hgic.clemson.edu",
  "extension.colostate.edu",
  "extension.illinois.edu",
  "ucanr.edu",
  "extension.uga.edu",
  "extension.oregonstate.edu",
  "extension.msstate.edu",
  "plants.ces.ncsu.edu",
  "gardening.cals.cornell.edu",
  "extension.unh.edu",
  "extension.umd.edu",
  "edis.ifas.ufl.edu",
  "gardeningsolutions.ifas.ufl.edu",
  "aggie-horticulture.tamu.edu",
  "extension.usu.edu",
] as const;

export type TavilySource = {
  title: string;
  url: string;
  domain: string | null;
  excerpt: string;
  score: number | null;
  publishedAt: string | null;
};

export type TavilySearchResult =
  | { ok: true; answer: string | null; sources: TavilySource[]; latencyMs: number; requestId: string | null }
  | { ok: false; error: "timeout" | "network" | "http" | "bad_response"; status?: number; latencyMs: number };

type SearchResponse = {
  answer?: string | null;
  request_id?: string;
  results?: { title?: string; url?: string; content?: string; score?: number; published_date?: string }[];
};

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function domainOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export async function searchTavily(options: {
  apiKey: string;
  baseUrl: string;
  query: string;
  maxResults?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<TavilySearchResult> {
  const { apiKey, baseUrl, query, maxResults = 5, timeoutMs = 20_000 } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/search`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query,
        search_depth: "advanced",
        max_results: maxResults,
        include_answer: "basic",
        include_domains: TRUSTED_DOMAINS,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const aborted = err instanceof Error && err.name === "AbortError";
    return { ok: false, error: aborted ? "timeout" : "network", latencyMs: Date.now() - started };
  }
  clearTimeout(timer);
  const latencyMs = Date.now() - started;
  if (!response.ok) return { ok: false, error: "http", status: response.status, latencyMs };

  let body: SearchResponse;
  try {
    body = (await response.json()) as SearchResponse;
  } catch {
    return { ok: false, error: "bad_response", latencyMs };
  }
  if (!Array.isArray(body.results)) return { ok: false, error: "bad_response", latencyMs };

  const sources = body.results
    .flatMap((r) => (typeof r.url === "string" && /^https?:\/\//i.test(r.url) ? [{ ...r, url: r.url }] : []))
    .map((r) => ({
      title: clip((r.title ?? "").trim() || r.url, 500),
      url: r.url.slice(0, 2048),
      domain: domainOf(r.url),
      excerpt: clip((r.content ?? "").replace(/\s+/g, " ").trim(), 2000),
      score: typeof r.score === "number" && r.score >= 0 && r.score <= 1 ? r.score : null,
      publishedAt: r.published_date && Number.isFinite(Date.parse(r.published_date)) ? new Date(r.published_date).toISOString() : null,
    }));

  return {
    ok: true,
    answer: typeof body.answer === "string" && body.answer.trim() ? clip(body.answer.trim(), 2000) : null,
    sources,
    latencyMs,
    requestId: body.request_id ?? null,
  };
}
