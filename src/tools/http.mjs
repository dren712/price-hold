// One bounded JSON GET/POST. Never throws: every failure becomes { ok: false }.
export async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 8000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}`, retryable: res.status === 429 || res.status >= 500, json };
    if (json === null) return { ok: false, status: res.status, error: 'response was not JSON', retryable: true };
    return { ok: true, status: res.status, json };
  } catch (err) {
    const timeout = err?.name === 'AbortError';
    return { ok: false, status: 0, error: timeout ? `timed out after ${timeoutMs} ms` : `network error: ${err?.message ?? err}`, retryable: true };
  } finally {
    clearTimeout(timer);
  }
}
