// End-to-end: starts the real CLI over stdio (like Claude Desktop) against a fake WooCommerce store.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startMockStore, KEY, SECRET } from './mock-store.js';
import { WooClient } from '../src/woo.js';

const BIN = fileURLToPath(new URL('../bin/woocommerce-mcp.js', import.meta.url));

async function connect(env) {
  const client = new Client({ name: 'woocommerce-mcp-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN], env: { ...process.env, ...env } }));
  return client;
}

let store;
before(async () => { store = await startMockStore(); });
after(async () => { await store.close(); });

describe('read-only (default)', () => {
  let client;
  before(async () => { client = await connect({ WOOCOMMERCE_URL: store.url, WOOCOMMERCE_KEY: KEY, WOOCOMMERCE_SECRET: SECRET }); });
  after(async () => { await client.close(); });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });

  test('only read tools are offered', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
      ['find_customers', 'get_order', 'list_orders', 'list_products', 'low_stock', 'sales_report', 'store_overview']);
    for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);
  });

  test('store_overview', async () => {
    const s = (await call('store_overview')).structuredContent;
    assert.equal(s.changes_enabled, false);
    assert.deepEqual(s.orders_by_status, { processing: 1, 'on-hold': 1, completed: 2, cancelled: 1 });
    assert.equal(s.published_products, 4);
    assert.equal(s.out_of_stock_products, 1);
    assert.equal(s.recent_orders[0].number, '104');
    assert.equal(s.recent_orders[0].items, '2 x Lawn Suit');
  });

  test('sales_report computes exact totals', async () => {
    const r = (await call('sales_report', { from: '2026-11-01', to: '2026-11-30' })).structuredContent;
    // 101 completed 5,200 + 102 processing 3,200 + 103 completed 10,200; 104 cancelled and 105 (October) excluded
    assert.equal(r.orders, 3);
    assert.equal(r.gross_sales, 18600);
    assert.equal(r.refunds, 2500);
    assert.equal(r.net_sales, 16100);
    assert.equal(r.discounts, 500);
    assert.equal(r.shipping, 600);
    assert.equal(r.average_order_value, 6200);
    assert.equal(r.items_sold, 8);
    assert.deepEqual(r.by_day, { '2026-11-02': { orders: 2, sales: 8400 }, '2026-11-05': { orders: 1, sales: 7700 } });
    assert.deepEqual(r.top_products[0], { product_id: 11, name: 'Lawn Suit', sku: 'LS-1', quantity: 6, revenue: 14500 });
    assert.equal(r.top_products[2].variation_id, 31);
    assert.deepEqual(r.top_customers[0], { customer: 'Ali Raza', email: 'ali@example.com', orders: 2, spent: 12900 });
    assert.deepEqual(r.by_payment_method, { 'Cash on delivery': { orders: 2, sales: 15400 }, JazzCash: { orders: 1, sales: 3200 } });
    assert.equal(r.top_cities[1].city, 'karachi');
    const sent = store.log.filter((l) => l.path.endsWith('/orders') && l.query.after === '2026-11-01T00:00:00').pop();
    assert.equal(sent.query.status, 'completed,processing,on-hold');
    assert.equal(sent.query.before, '2026-11-30T23:59:59');
  });

  test('sales_report rejects reversed dates and bad formats', async () => {
    assert.match((await call('sales_report', { from: '2026-12-01', to: '2026-11-01' })).content[0].text, /after the end date/);
    assert.equal((await call('sales_report', { from: '01/11/2026' })).isError, true);
  });

  test('list_orders and get_order', async () => {
    const l = (await call('list_orders', { status: 'completed' })).structuredContent;
    assert.equal(l.total_matching, 2);
    assert.deepEqual(l.orders.map((o) => o.id), [103, 101]);
    const s = (await call('list_orders', { search: 'sana' })).structuredContent;
    assert.equal(s.orders[0].customer, 'Sana Tariq');
    const o = (await call('get_order', { order_id: 103 })).structuredContent;
    assert.equal(o.subtotal, 10500);
    assert.equal(o.refunded, 2500);
    assert.equal(o.line_items.length, 2);
    const withNotes = (await call('get_order', { order_id: 101 })).structuredContent;
    assert.deepEqual(withNotes.notes, [{ date: '2026-11-02 10:05', note: 'Order status changed.', to_customer: false }]);
    assert.match((await call('get_order', { order_id: 999 })).content[0].text, /Not found/);
  });

  test('list_products and low_stock include variations', async () => {
    const p = (await call('list_products', { orderby: 'popularity', limit: 2 })).structuredContent;
    assert.equal(p.total_matching, 4);
    assert.equal(p.pages, 2);
    assert.equal(p.products[0].name, 'Lawn Suit');
    assert.equal(p.products[0].stock_quantity, 3);
    const low = (await call('low_stock', { threshold: 5 })).structuredContent;
    assert.deepEqual(low.items.map((i) => i.name), ['Cap', 'Shawl - Red', 'Lawn Suit']);
    assert.equal(low.out_of_stock, 2);
    assert.equal(low.items[1].variation_id, 31);
  });

  test('find_customers', async () => {
    const c = (await call('find_customers', { search: 'ali' })).structuredContent;
    assert.deepEqual(c.customers[0], { id: 7, name: 'Ali Raza', email: 'ali@example.com', phone: '03001234567', city: 'Lahore', registered: '2026-01-05', paying_customer: true });
  });
});

describe('changes enabled', () => {
  let client;
  before(async () => { client = await connect({ WOOCOMMERCE_URL: store.url, WOOCOMMERCE_KEY: KEY, WOOCOMMERCE_SECRET: SECRET, WOOCOMMERCE_ALLOW_WRITES: 'true' }); });
  after(async () => { await client.close(); });
  const call = (name, args = {}) => client.callTool({ name, arguments: args });

  test('write tools appear', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['update_order_status', 'add_order_note', 'update_stock', 'update_price']) assert.ok(names.includes(n), n);
  });

  test('update_order_status with a note, and no-op when unchanged', async () => {
    const r = (await call('update_order_status', { order_id: 102, status: 'completed', note: 'Delivered by TCS' })).structuredContent;
    assert.deepEqual(r, { order_id: 102, number: '102', changed: true, previous_status: 'processing', status: 'completed', note_added: true });
    assert.equal(store.db.notes[102].at(-1).note, 'Delivered by TCS');
    assert.equal(store.db.notes[102].at(-1).customer_note, false);
    const again = (await call('update_order_status', { order_id: 102, status: 'completed' })).structuredContent;
    assert.equal(again.changed, false);
  });

  test('add_order_note to customer', async () => {
    const r = (await call('add_order_note', { order_id: 101, note: 'Your parcel is on the way', notify_customer: true })).structuredContent;
    assert.equal(r.emailed_to_customer, true);
    assert.equal(store.db.notes[101].at(-1).customer_note, true);
  });

  test('update_stock for a product and a variation', async () => {
    const r = (await call('update_stock', { product_id: 11, quantity: 25 })).structuredContent;
    assert.deepEqual([r.previous_quantity, r.quantity, r.stock_status], [3, 25, 'instock']);
    const v = (await call('update_stock', { product_id: 13, variation_id: 31, quantity: 10 })).structuredContent;
    assert.deepEqual([v.previous_quantity, v.quantity, v.stock_status], [0, 10, 'instock']);
    assert.deepEqual(store.log.at(-1).body, { manage_stock: true, stock_quantity: 10 });
  });

  test('update_price checks the sale price and can end a sale', async () => {
    assert.match((await call('update_price', { product_id: 12, sale_price: 3500 })).content[0].text, /must be lower/);
    const r = (await call('update_price', { product_id: 12, sale_price: 2700 })).structuredContent;
    assert.deepEqual(r.now, { regular_price: 3000, sale_price: 2700, price: 2700 });
    const end = (await call('update_price', { product_id: 12, sale_price: null })).structuredContent;
    assert.deepEqual(end.now, { regular_price: 3000, sale_price: null, price: 3000 });
    assert.deepEqual(store.log.at(-1).body, { sale_price: '' });
    assert.equal((await call('update_price', { product_id: 12 })).isError, true);
  });
});

describe('connection problems give clear messages', () => {
  test('missing settings', async () => {
    const client = await connect({ WOOCOMMERCE_URL: '', WOOCOMMERCE_KEY: '', WOOCOMMERCE_SECRET: '' });
    const r = await client.callTool({ name: 'store_overview', arguments: {} });
    assert.match(r.content[0].text, /Set WOOCOMMERCE_URL, WOOCOMMERCE_KEY, WOOCOMMERCE_SECRET/);
    await client.close();
  });

  test('wrong key', async () => {
    const client = await connect({ WOOCOMMERCE_URL: store.url, WOOCOMMERCE_KEY: 'ck_wrong', WOOCOMMERCE_SECRET: SECRET });
    const r = await client.callTool({ name: 'list_orders', arguments: {} });
    assert.match(r.content[0].text, /rejected the API key \(401\)/);
    await client.close();
  });

  test('plain http is refused for real stores, and https uses Basic auth', async () => {
    const http = new WooClient({ url: 'http://shop.example.com', key: 'k', secret: 's' });
    await assert.rejects(http.get('orders'), /must start with https/);
    let seen;
    const fake = async (u, init) => { seen = { url: String(u), auth: init.headers.Authorization }; return new Response('[]', { status: 200 }); };
    await new WooClient({ url: 'shop.example.com/', key: 'k', secret: 's' }, { fetchImpl: fake }).get('orders', { status: 'completed' });
    assert.equal(seen.url, 'https://shop.example.com/wp-json/wc/v3/orders?status=completed');
    assert.equal(seen.auth, `Basic ${Buffer.from('k:s').toString('base64')}`);
  });

  test('site without WooCommerce', async () => {
    const fake = async () => new Response('<html>Hello</html>', { status: 200 });
    await assert.rejects(new WooClient({ url: 'https://example.com', key: 'k', secret: 's' }, { fetchImpl: fake }).get('orders'), /didn't return WooCommerce data/);
  });
});
