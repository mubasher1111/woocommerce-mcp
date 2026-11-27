// Minimal WooCommerce REST API (wc/v3) client: authentication, pagination, friendly errors.

const TIMEOUT_MS = 30_000;

export class WooError extends Error {}

/**
 * Reads the store settings from environment variables.
 * WOOCOMMERCE_URL     https://yourstore.com
 * WOOCOMMERCE_KEY     ck_...
 * WOOCOMMERCE_SECRET  cs_...
 */
export function configFromEnv(env = process.env) {
  const url = (env.WOOCOMMERCE_URL || '').trim().replace(/\/+$/, '');
  const key = (env.WOOCOMMERCE_KEY || '').trim();
  const secret = (env.WOOCOMMERCE_SECRET || '').trim();
  return {
    url,
    key,
    secret,
    allowWrites: /^(1|true|yes)$/i.test(env.WOOCOMMERCE_ALLOW_WRITES || ''),
  };
}

export function missingConfig(cfg) {
  const missing = [];
  if (!cfg.url) missing.push('WOOCOMMERCE_URL');
  if (!cfg.key) missing.push('WOOCOMMERCE_KEY');
  if (!cfg.secret) missing.push('WOOCOMMERCE_SECRET');
  return missing;
}

function isLocal(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname.endsWith('.localhost') || hostname.endsWith('.test');
}

export class WooClient {
  constructor(cfg, { fetchImpl = globalThis.fetch } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  url(path, query = {}) {
    const missing = missingConfig(this.cfg);
    if (missing.length) {
      throw new WooError(`The store isn't connected yet. Set ${missing.join(', ')} in the MCP server settings (see the setup guide: https://zexcart.site/woocommerce-mcp/).`);
    }
    let base;
    try {
      base = new URL(this.cfg.url.includes('://') ? this.cfg.url : `https://${this.cfg.url}`);
    } catch {
      throw new WooError(`WOOCOMMERCE_URL "${this.cfg.url}" isn't a valid web address. Use something like https://yourstore.com`);
    }
    if (base.protocol !== 'https:' && !isLocal(base.hostname)) {
      throw new WooError('WOOCOMMERCE_URL must start with https:// so your API key is sent securely.');
    }
    const u = new URL(`${base.pathname.replace(/\/+$/, '')}/wp-json/wc/v3/${path.replace(/^\/+/, '')}`, base.origin);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    return u;
  }

  async request(method, path, { query, body } = {}) {
    const u = this.url(path, query);
    const headers = { Accept: 'application/json', 'User-Agent': 'woocommerce-mcp' };
    if (u.protocol === 'https:') {
      headers.Authorization = `Basic ${Buffer.from(`${this.cfg.key}:${this.cfg.secret}`).toString('base64')}`;
    } else {
      // Local development stores over plain http: WooCommerce accepts the key as query parameters.
      u.searchParams.set('consumer_key', this.cfg.key);
      u.searchParams.set('consumer_secret', this.cfg.secret);
    }
    if (body) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await this.fetch(u, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err?.name === 'TimeoutError' ? 'the store took longer than 30 seconds to answer' : (err?.cause?.code || err?.message || 'network error');
      throw new WooError(`Couldn't reach ${u.origin}: ${reason}.`);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new WooError(explain(res.status, data, u.origin));
    if (data === null && text) {
      throw new WooError(`${u.origin} didn't return WooCommerce data. Check WOOCOMMERCE_URL is your store's address and that WooCommerce is active. A security plugin or firewall may also be blocking the REST API.`);
    }
    return {
      data,
      total: Number(res.headers.get('x-wp-total') ?? NaN),
      totalPages: Number(res.headers.get('x-wp-totalpages') ?? NaN),
    };
  }

  async get(path, query) {
    return (await this.request('GET', path, { query })).data;
  }

  /** Fetches up to maxPages pages of 100. Returns { items, total, truncated }. */
  async list(path, query = {}, maxPages = 20) {
    const items = [];
    let page = 1;
    let total = 0;
    let totalPages = 1;
    do {
      const r = await this.request('GET', path, { query: { ...query, per_page: 100, page } });
      items.push(...(r.data || []));
      total = Number.isFinite(r.total) ? r.total : items.length;
      totalPages = Number.isFinite(r.totalPages) ? r.totalPages : 1;
      page++;
    } while (page <= totalPages && page <= maxPages);
    return { items, total, truncated: totalPages > maxPages };
  }

  async put(path, body) {
    return (await this.request('PUT', path, { body })).data;
  }

  async post(path, body) {
    return (await this.request('POST', path, { body })).data;
  }
}

function explain(status, data, origin) {
  const msg = data?.message ? ` WooCommerce said: "${String(data.message).replace(/<[^>]+>/g, '')}"` : '';
  if (status === 401) {
    return `WooCommerce rejected the API key (401). Check WOOCOMMERCE_KEY and WOOCOMMERCE_SECRET, and that the key's user is a shop manager or administrator.${msg}`;
  }
  if (status === 403) {
    return `The API key isn't allowed to do this (403). For changes, the key needs Read/Write permission (WooCommerce > Settings > Advanced > REST API).${msg}`;
  }
  if (status === 404) {
    if (data?.code === 'rest_no_route') {
      return `${origin} has no WooCommerce API. Check WOOCOMMERCE_URL, that WooCommerce is active, and that Settings > Permalinks is not set to "Plain".`;
    }
    return `Not found (404).${msg}`;
  }
  if (status === 400) return `WooCommerce couldn't accept the request (400).${msg}`;
  if (status === 429) return 'The store is rate-limiting requests (429). Wait a minute and try again.';
  return `The store returned an error (${status}).${msg}`;
}
