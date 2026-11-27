// A small fake WooCommerce REST API (wc/v3) for tests: enough routes, filters and pagination
// to exercise every tool, and a request log to check what the server sent.
import { createServer } from 'node:http';

export const KEY = 'ck_test';
export const SECRET = 'cs_test';

const order = (id, status, date, total, extra = {}) => ({
  id, number: String(id), status, currency: 'PKR', date_created: `${date}T10:00:00`,
  total: String(total), total_tax: '0.00', shipping_total: '200.00', discount_total: '0.00',
  payment_method: 'cod', payment_method_title: 'Cash on delivery',
  billing: { first_name: 'Ali', last_name: 'Raza', email: 'ali@example.com', phone: '03001234567', city: 'Lahore' },
  line_items: [{ product_id: 11, variation_id: 0, name: 'Lawn Suit', sku: 'LS-1', quantity: 2, price: 2500, subtotal: '5000.00', total: '5000.00' }],
  refunds: [], coupon_lines: [], ...extra,
});

export function fixtures() {
  return {
    orders: [
      order(101, 'completed', '2026-11-02', 5200),
      order(102, 'processing', '2026-11-02', 3200, {
        billing: { first_name: 'Sana', last_name: 'Tariq', email: 'sana@example.com', city: 'karachi' },
        payment_method_title: 'JazzCash',
        line_items: [{ product_id: 12, variation_id: 0, name: 'Kurta', sku: 'KR-1', quantity: 1, price: 3000, subtotal: '3000.00', total: '3000.00' }],
      }),
      order(103, 'completed', '2026-11-05', 10200, {
        discount_total: '500.00',
        refunds: [{ id: 1, total: '-2500.00' }],
        line_items: [
          { product_id: 11, variation_id: 0, name: 'Lawn Suit', sku: 'LS-1', quantity: 4, price: 2500, subtotal: '10000.00', total: '9500.00' },
          { product_id: 13, variation_id: 31, name: 'Shawl - Red', sku: 'SH-R', quantity: 1, price: 500, subtotal: '500.00', total: '500.00' },
        ],
      }),
      order(104, 'cancelled', '2026-11-06', 999),
      order(105, 'on-hold', '2026-10-30', 700),
    ],
    notes: { 101: [{ id: 1, date_created: '2026-11-02T10:05:00', note: '<p>Order status changed.</p>', customer_note: false }] },
    products: [
      { id: 11, name: 'Lawn Suit', sku: 'LS-1', type: 'simple', status: 'publish', price: '2500', regular_price: '2500', sale_price: '', manage_stock: true, stock_quantity: 3, stock_status: 'instock', total_sales: 6, categories: [{ name: 'Women' }] },
      { id: 12, name: 'Kurta', sku: 'KR-1', type: 'simple', status: 'publish', price: '3000', regular_price: '3000', sale_price: '', manage_stock: true, stock_quantity: 40, stock_status: 'instock', total_sales: 1, categories: [] },
      { id: 13, name: 'Shawl', sku: 'SH', type: 'variable', status: 'publish', price: '500', regular_price: '', sale_price: '', manage_stock: false, stock_quantity: null, stock_status: 'instock', total_sales: 1, categories: [] },
      { id: 14, name: 'Cap', sku: 'CP', type: 'simple', status: 'publish', price: '300', regular_price: '300', sale_price: '', manage_stock: false, stock_quantity: null, stock_status: 'outofstock', total_sales: 0, categories: [] },
    ],
    variations: {
      13: [
        { id: 31, sku: 'SH-R', price: '500', regular_price: '500', sale_price: '', manage_stock: true, stock_quantity: 0, stock_status: 'outofstock', attributes: [{ option: 'Red' }] },
        { id: 32, sku: 'SH-B', price: '500', regular_price: '500', sale_price: '', manage_stock: true, stock_quantity: 12, stock_status: 'instock', attributes: [{ option: 'Blue' }] },
      ],
    },
    customers: [
      { id: 7, first_name: 'Ali', last_name: 'Raza', username: 'ali', email: 'ali@example.com', date_created: '2026-01-05T09:00:00', is_paying_customer: true, billing: { phone: '03001234567', city: 'Lahore' } },
    ],
  };
}

export async function startMockStore() {
  const db = fixtures();
  const log = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const chunk of req) body += chunk;
    log.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: body ? JSON.parse(body) : undefined });
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    if (url.searchParams.get('consumer_key') !== KEY || url.searchParams.get('consumer_secret') !== SECRET) {
      return send(401, { code: 'woocommerce_rest_authentication_error', message: 'Invalid signature - provided signature does not match.' });
    }
    const m = url.pathname.match(/^\/wp-json\/wc\/v3\/(.+)$/);
    if (!m) return send(404, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.' });
    const route = m[1];
    const q = url.searchParams;
    const page = (items) => {
      const per = Number(q.get('per_page') || 10);
      const p = Number(q.get('page') || 1);
      const pages = Math.max(1, Math.ceil(items.length / per));
      send(200, items.slice((p - 1) * per, p * per), { 'X-WP-Total': String(items.length), 'X-WP-TotalPages': String(pages) });
    };
    let mm;
    if (req.method === 'GET' && route === 'reports/orders/totals') {
      const counts = {};
      for (const o of db.orders) counts[o.status] = (counts[o.status] || 0) + 1;
      return send(200, ['pending', 'processing', 'on-hold', 'completed', 'cancelled'].map((s) => ({ slug: s, name: s, total: counts[s] || 0 })));
    }
    if (req.method === 'GET' && route === 'orders') {
      let items = [...db.orders];
      if (q.get('status')) items = items.filter((o) => q.get('status').split(',').includes(o.status));
      if (q.get('after')) items = items.filter((o) => o.date_created >= q.get('after'));
      if (q.get('before')) items = items.filter((o) => o.date_created <= q.get('before'));
      if (q.get('search')) items = items.filter((o) => JSON.stringify(o).toLowerCase().includes(q.get('search').toLowerCase()));
      items.sort((a, b) => (q.get('order') === 'asc' ? 1 : -1) * a.date_created.localeCompare(b.date_created));
      return page(items);
    }
    if ((mm = route.match(/^orders\/(\d+)\/notes$/))) {
      const id = Number(mm[1]);
      if (req.method === 'POST') {
        const n = { id: 99, date_created: '2026-11-27T12:00:00', note: JSON.parse(body).note, customer_note: JSON.parse(body).customer_note };
        (db.notes[id] ??= []).push(n);
        return send(201, n);
      }
      return send(200, db.notes[id] || []);
    }
    if ((mm = route.match(/^orders\/(\d+)$/))) {
      const o = db.orders.find((x) => x.id === Number(mm[1]));
      if (!o) return send(404, { code: 'woocommerce_rest_shop_order_invalid_id', message: 'Invalid ID.' });
      if (req.method === 'PUT') Object.assign(o, JSON.parse(body));
      return send(200, o);
    }
    if (req.method === 'GET' && route === 'products') {
      let items = [...db.products];
      if (q.get('stock_status')) items = items.filter((p) => p.stock_status === q.get('stock_status'));
      if (q.get('sku')) items = items.filter((p) => p.sku === q.get('sku'));
      if (q.get('search')) items = items.filter((p) => p.name.toLowerCase().includes(q.get('search').toLowerCase()));
      if (q.get('orderby') === 'popularity') items.sort((a, b) => b.total_sales - a.total_sales);
      return page(items);
    }
    if ((mm = route.match(/^products\/(\d+)\/variations$/))) return page(db.variations[mm[1]] || []);
    const applyProduct = (p) => {
      const b = JSON.parse(body);
      Object.assign(p, b);
      if ('stock_quantity' in b) p.stock_status = b.stock_quantity > 0 ? 'instock' : 'outofstock';
      if ('regular_price' in b || 'sale_price' in b) p.price = p.sale_price || p.regular_price;
    };
    if ((mm = route.match(/^products\/(\d+)\/variations\/(\d+)$/))) {
      const v = (db.variations[mm[1]] || []).find((x) => x.id === Number(mm[2]));
      if (!v) return send(404, { code: 'woocommerce_rest_invalid_id', message: 'Invalid ID.' });
      if (req.method === 'PUT') applyProduct(v);
      return send(200, v);
    }
    if ((mm = route.match(/^products\/(\d+)$/))) {
      const p = db.products.find((x) => x.id === Number(mm[1]));
      if (!p) return send(404, { code: 'woocommerce_rest_product_invalid_id', message: 'Invalid ID.' });
      if (req.method === 'PUT') applyProduct(p);
      return send(200, p);
    }
    if (req.method === 'GET' && route === 'customers') {
      const s = (q.get('search') || '').toLowerCase();
      return page(db.customers.filter((c) => !s || JSON.stringify(c).toLowerCase().includes(s)));
    }
    return send(404, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, db, log, close: () => new Promise((r) => server.close(r)) };
}
