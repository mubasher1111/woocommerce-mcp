// woocommerce-mcp: lets Claude and other AI assistants work with a WooCommerce store:
// sales reports, orders, products, stock and customers. Read-only unless the store owner
// sets WOOCOMMERCE_ALLOW_WRITES=true.

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { WooClient, WooError, configFromEnv } from './woo.js';

export const VERSION = '1.0.0';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const ORDER_STATUSES = ['pending', 'processing', 'on-hold', 'completed', 'cancelled', 'refunded', 'failed', 'draft'];
const SALE_STATUSES = ['completed', 'processing', 'on-hold'];

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
const fail = (message) => ({ content: [{ type: 'text', text: message }], isError: true });
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);
const r2 = (n) => Math.round(n * 100) / 100;
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Wraps a tool so store/API errors come back as a clear message for the assistant. */
const safe = (fn) => async (args) => {
  try {
    return await fn(args ?? {});
  } catch (err) {
    if (err instanceof WooError) return fail(err.message);
    return fail(`Unexpected error: ${err?.message ?? err}`);
  }
};

function customerName(o) {
  const b = o.billing || {};
  return [b.first_name, b.last_name].filter(Boolean).join(' ').trim() || b.company || '(guest)';
}

function briefOrder(o) {
  const b = o.billing || {};
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    date: (o.date_created || '').slice(0, 16).replace('T', ' '),
    customer: customerName(o),
    email: b.email || undefined,
    phone: b.phone || undefined,
    city: b.city || undefined,
    total: num(o.total),
    currency: o.currency,
    payment: o.payment_method_title || o.payment_method || undefined,
    items: (o.line_items || []).map((li) => `${li.quantity} x ${li.name}`).join(', '),
  };
}

function fullOrder(o) {
  const b = o.billing || {};
  const s = o.shipping || {};
  return {
    ...briefOrder(o),
    date_paid: o.date_paid || undefined,
    date_completed: o.date_completed || undefined,
    billing: {
      name: customerName(o), company: b.company || undefined, email: b.email || undefined, phone: b.phone || undefined,
      address: [b.address_1, b.address_2, b.city, b.state, b.postcode, b.country].filter(Boolean).join(', '),
    },
    shipping_address: [s.first_name && `${s.first_name} ${s.last_name || ''}`.trim(), s.address_1, s.address_2, s.city, s.state, s.postcode, s.country].filter(Boolean).join(', ') || undefined,
    line_items: (o.line_items || []).map((li) => ({
      product_id: li.product_id, variation_id: li.variation_id || undefined, name: li.name, sku: li.sku || undefined,
      quantity: li.quantity, price: num(li.price), total: num(li.total),
    })),
    subtotal: r2((o.line_items || []).reduce((a, li) => a + num(li.subtotal), 0)),
    discount: num(o.discount_total),
    shipping: num(o.shipping_total),
    tax: num(o.total_tax),
    total: num(o.total),
    refunded: r2(-(o.refunds || []).reduce((a, r) => a + num(r.total), 0)),
    coupons: (o.coupon_lines || []).map((c) => c.code),
    customer_note: o.customer_note || undefined,
  };
}

function briefProduct(p) {
  return {
    id: p.id,
    name: p.name,
    sku: p.sku || undefined,
    type: p.type,
    status: p.status,
    price: num(p.price),
    regular_price: num(p.regular_price),
    sale_price: p.sale_price ? num(p.sale_price) : undefined,
    stock_status: p.stock_status,
    stock_quantity: p.manage_stock ? p.stock_quantity : undefined,
    total_sales: p.total_sales !== undefined ? num(p.total_sales) : undefined,
    categories: (p.categories || []).map((c) => c.name).join(', ') || undefined,
    link: p.permalink || undefined,
  };
}

/** Totals for orders, computed here so every number is exact. */
export function summarizeSales(orders) {
  const out = {
    orders: orders.length, currency: orders[0]?.currency, gross_sales: 0, discounts: 0, shipping: 0, tax: 0, refunds: 0,
    net_sales: 0, average_order_value: 0, items_sold: 0,
  };
  const byDay = {};
  const products = {};
  const customers = {};
  const payment = {};
  const cities = {};
  const statuses = {};
  for (const o of orders) {
    const total = num(o.total);
    const refunded = -(o.refunds || []).reduce((a, r) => a + num(r.total), 0);
    out.gross_sales += total;
    out.discounts += num(o.discount_total);
    out.shipping += num(o.shipping_total);
    out.tax += num(o.total_tax);
    out.refunds += refunded;
    const day = (o.date_created || '').slice(0, 10);
    byDay[day] ??= { orders: 0, sales: 0 };
    byDay[day].orders++;
    byDay[day].sales += total - refunded;
    for (const li of o.line_items || []) {
      const key = li.variation_id ? `${li.product_id}:${li.variation_id}` : String(li.product_id);
      products[key] ??= { product_id: li.product_id, variation_id: li.variation_id || undefined, name: li.name, sku: li.sku || undefined, quantity: 0, revenue: 0 };
      products[key].quantity += num(li.quantity);
      products[key].revenue += num(li.total);
      out.items_sold += num(li.quantity);
    }
    const ckey = (o.billing?.email || customerName(o)).toLowerCase();
    customers[ckey] ??= { customer: customerName(o), email: o.billing?.email || undefined, orders: 0, spent: 0 };
    customers[ckey].orders++;
    customers[ckey].spent += total - refunded;
    const pm = o.payment_method_title || o.payment_method || 'Unknown';
    payment[pm] ??= { orders: 0, sales: 0 };
    payment[pm].orders++;
    payment[pm].sales += total;
    const city = (o.billing?.city || 'Unknown').trim();
    const cityKey = city.toLowerCase();
    cities[cityKey] ??= { city, orders: 0, sales: 0 };
    cities[cityKey].orders++;
    cities[cityKey].sales += total;
    statuses[o.status] = (statuses[o.status] || 0) + 1;
  }
  out.net_sales = out.gross_sales - out.refunds;
  out.average_order_value = out.orders ? out.gross_sales / out.orders : 0;
  for (const k of ['gross_sales', 'discounts', 'shipping', 'tax', 'refunds', 'net_sales', 'average_order_value']) out[k] = r2(out[k]);
  const round = (o) => ({ ...o, ...(o.sales !== undefined && { sales: r2(o.sales) }), ...(o.revenue !== undefined && { revenue: r2(o.revenue) }), ...(o.spent !== undefined && { spent: r2(o.spent) }) });
  return {
    ...out,
    by_status: statuses,
    by_day: Object.fromEntries(Object.entries(byDay).sort().map(([d, v]) => [d, round(v)])),
    top_products: Object.values(products).sort((a, b) => b.revenue - a.revenue).slice(0, 10).map(round),
    top_customers: Object.values(customers).sort((a, b) => b.spent - a.spent).slice(0, 10).map(round),
    by_payment_method: Object.fromEntries(Object.entries(payment).map(([k, v]) => [k, round(v)])),
    top_cities: Object.values(cities).sort((a, b) => b.sales - a.sales).slice(0, 10).map(round),
  };
}

export function createServer({ client, config } = {}) {
  const cfg = config ?? configFromEnv();
  const woo = client ?? new WooClient(cfg);
  const server = new McpServer(
    { name: 'woocommerce-mcp', title: 'WooCommerce Store', version: VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Tools for the user\'s WooCommerce store. Use sales_report for any totals (sales, top products, ' +
        'top customers, by day or city) instead of adding up orders yourself. Amounts are in the store currency. ' +
        (cfg.allowWrites
          ? 'Changes are enabled: before calling update_order_status, add_order_note, update_stock or update_price, ' +
            'tell the user exactly what will change and get a clear yes. Never change many records without listing them first.'
          : 'The store is connected read-only: you can look things up but not change orders or products. If the user asks for ' +
            'a change, explain they can enable it by setting WOOCOMMERCE_ALLOW_WRITES=true and using a Read/Write key.'),
    },
  );

  server.registerTool(
    'store_overview',
    {
      title: 'Store overview',
      description: 'A quick look at the store: orders by status, number of products, how many are out of stock, and the 5 most recent orders. Use it first to check the connection.',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    safe(async () => {
      const [totals, products, outOfStock, recent] = await Promise.all([
        woo.get('reports/orders/totals'),
        woo.request('GET', 'products', { query: { per_page: 1, status: 'publish' } }),
        woo.request('GET', 'products', { query: { per_page: 1, status: 'publish', stock_status: 'outofstock' } }),
        woo.get('orders', { per_page: 5, orderby: 'date', order: 'desc' }),
      ]);
      return ok({
        store: cfg.url,
        changes_enabled: cfg.allowWrites,
        orders_by_status: Object.fromEntries((totals || []).filter((t) => t.total > 0).map((t) => [t.slug, t.total])),
        published_products: products.total,
        out_of_stock_products: outOfStock.total,
        recent_orders: (recent || []).map(briefOrder),
      });
    }),
  );

  server.registerTool(
    'sales_report',
    {
      title: 'Sales report',
      description:
        'Exact sales figures for a date range, calculated from the orders: order count, gross and net sales, refunds, ' +
        'discounts, shipping, tax, average order value, items sold, sales by day, top products, top customers, payment ' +
        'methods and cities. Counts completed, processing and on-hold orders unless statuses are given. Up to 2,000 orders.',
      inputSchema: z.object({
        from: dateOnly.optional().describe('Start date YYYY-MM-DD (default: first day of this month)'),
        to: dateOnly.optional().describe('End date YYYY-MM-DD, inclusive (default: today)'),
        statuses: z.array(z.enum(ORDER_STATUSES)).optional().describe('Order statuses to count'),
      }),
      annotations: READ_ONLY,
    },
    safe(async ({ from, to, statuses }) => {
      const end = to || today();
      const start = from || `${end.slice(0, 8)}01`;
      if (start > end) return fail('The start date is after the end date.');
      const list = await woo.list('orders', {
        after: `${start}T00:00:00`, before: `${end}T23:59:59`, status: (statuses?.length ? statuses : SALE_STATUSES).join(','),
        orderby: 'date', order: 'asc',
      });
      const report = summarizeSales(list.items);
      return ok({
        period: { from: start, to: end },
        statuses_counted: statuses?.length ? statuses : SALE_STATUSES,
        ...report,
        ...(list.truncated && { warning: `Only the first ${list.items.length} of ${list.total} orders were counted. Use a shorter date range for exact totals.` }),
      });
    }),
  );

  server.registerTool(
    'list_orders',
    {
      title: 'Find orders',
      description: 'Lists orders, newest first, filtered by status, date range, or a search term (order number, customer name, email or phone). Returns a short summary of each order.',
      inputSchema: z.object({
        status: z.enum(ORDER_STATUSES).optional(),
        from: dateOnly.optional().describe('Placed on or after YYYY-MM-DD'),
        to: dateOnly.optional().describe('Placed on or before YYYY-MM-DD'),
        search: z.string().optional().describe('Order number, customer name, email or phone'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
        page: z.number().int().min(1).optional(),
      }),
      annotations: READ_ONLY,
    },
    safe(async ({ status, from, to, search, limit = 20, page = 1 }) => {
      const r = await woo.request('GET', 'orders', {
        query: {
          status, search, per_page: limit, page, orderby: 'date', order: 'desc',
          after: from && `${from}T00:00:00`, before: to && `${to}T23:59:59`,
        },
      });
      return ok({ total_matching: r.total, page, pages: r.totalPages, orders: (r.data || []).map(briefOrder) });
    }),
  );

  server.registerTool(
    'get_order',
    {
      title: 'Order details',
      description: 'Full details of one order: customer and addresses, items, discounts, shipping, tax, refunds, coupons and the order notes history.',
      inputSchema: z.object({ order_id: z.number().int().positive().describe('The order ID (usually the same as the order number)') }),
      annotations: READ_ONLY,
    },
    safe(async ({ order_id }) => {
      const [order, notes] = await Promise.all([woo.get(`orders/${order_id}`), woo.get(`orders/${order_id}/notes`)]);
      return ok({
        ...fullOrder(order),
        notes: (notes || []).map((n) => ({ date: (n.date_created || '').slice(0, 16).replace('T', ' '), note: String(n.note || '').replace(/<[^>]+>/g, ''), to_customer: !!n.customer_note })),
      });
    }),
  );

  server.registerTool(
    'list_products',
    {
      title: 'Find products',
      description: 'Lists products with price, stock and total sales. Search by name or SKU, filter by stock status, or sort by best-selling (orderby "popularity").',
      inputSchema: z.object({
        search: z.string().optional().describe('Words in the product name'),
        sku: z.string().optional().describe('Exact SKU'),
        stock_status: z.enum(['instock', 'outofstock', 'onbackorder']).optional(),
        orderby: z.enum(['date', 'title', 'price', 'popularity', 'rating', 'id']).optional().describe('Default: date'),
        order: z.enum(['asc', 'desc']).optional(),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
        page: z.number().int().min(1).optional(),
      }),
      annotations: READ_ONLY,
    },
    safe(async ({ search, sku, stock_status, orderby, order, limit = 20, page = 1 }) => {
      const r = await woo.request('GET', 'products', {
        query: { search, sku, stock_status, orderby, order: order || (orderby === 'title' || orderby === 'price' ? 'asc' : 'desc'), per_page: limit, page },
      });
      return ok({ total_matching: r.total, page, pages: r.totalPages, products: (r.data || []).map(briefProduct) });
    }),
  );

  server.registerTool(
    'low_stock',
    {
      title: 'Low stock report',
      description: 'Finds products and variations that are out of stock or at/below a stock threshold, so the user knows what to reorder. Checks variations of variable products too (up to 50 variable products).',
      inputSchema: z.object({
        threshold: z.number().int().min(0).optional().describe('Report items with this many or fewer in stock (default 5)'),
      }),
      annotations: READ_ONLY,
    },
    safe(async ({ threshold = 5 }) => {
      const { items, truncated } = await woo.list('products', { status: 'publish' });
      const low = [];
      const push = (p, parent) => {
        const qty = p.manage_stock ? p.stock_quantity : null;
        if (p.stock_status === 'outofstock' || (qty !== null && qty <= threshold)) {
          low.push({
            product_id: parent ? parent.id : p.id,
            variation_id: parent ? p.id : undefined,
            name: parent ? `${parent.name} - ${(p.attributes || []).map((a) => a.option).join(', ')}` : p.name,
            sku: p.sku || undefined,
            stock_quantity: qty ?? undefined,
            stock_status: p.stock_status,
            total_sales: parent ? undefined : num(p.total_sales),
          });
        }
      };
      const variable = [];
      for (const p of items) {
        if (p.type === 'variable') variable.push(p);
        else push(p);
      }
      for (const p of variable.slice(0, 50)) {
        const vars = await woo.list(`products/${p.id}/variations`, {}, 3);
        if (!vars.items.length) push(p);
        for (const v of vars.items) push(v, p);
      }
      low.sort((a, b) => (a.stock_quantity ?? -1) - (b.stock_quantity ?? -1));
      return ok({
        threshold,
        products_checked: items.length,
        low_or_out: low.length,
        out_of_stock: low.filter((x) => x.stock_status === 'outofstock').length,
        items: low,
        ...((truncated || variable.length > 50) && { warning: 'The store has more products than one check covers; some were not checked.' }),
      });
    }),
  );

  server.registerTool(
    'find_customers',
    {
      title: 'Find customers',
      description: 'Finds registered customers by name or email, with contact details and location. Guest buyers appear in orders (list_orders search) and in sales_report top_customers, not here.',
      inputSchema: z.object({
        search: z.string().optional().describe('Name or email'),
        limit: z.number().int().min(1).max(100).optional().describe('Default 20'),
      }),
      annotations: READ_ONLY,
    },
    safe(async ({ search, limit = 20 }) => {
      const r = await woo.request('GET', 'customers', { query: { search, per_page: limit, role: 'all' } });
      return ok({
        total_matching: r.total,
        customers: (r.data || []).map((c) => ({
          id: c.id,
          name: [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username,
          email: c.email,
          phone: c.billing?.phone || undefined,
          city: c.billing?.city || undefined,
          registered: (c.date_created || '').slice(0, 10),
          paying_customer: c.is_paying_customer,
        })),
      });
    }),
  );

  if (!cfg.allowWrites) return server;

  // ---------- Changes (only when WOOCOMMERCE_ALLOW_WRITES=true) ----------
  server.registerTool(
    'update_order_status',
    {
      title: 'Change order status',
      description: 'Changes an order\'s status (for example processing → completed), optionally adding a private note. WooCommerce may email the customer about the new status. Confirm with the user first.',
      inputSchema: z.object({
        order_id: z.number().int().positive(),
        status: z.enum(ORDER_STATUSES.filter((s) => s !== 'draft')),
        note: z.string().optional().describe('Private note to add, e.g. the reason'),
      }),
      annotations: WRITE,
    },
    safe(async ({ order_id, status, note }) => {
      const before = await woo.get(`orders/${order_id}`);
      if (before.status === status) return ok({ order_id, status, changed: false, message: `Order #${before.number} is already ${status}.` });
      const after = await woo.put(`orders/${order_id}`, { status });
      if (note) await woo.post(`orders/${order_id}/notes`, { note, customer_note: false });
      return ok({ order_id, number: after.number, changed: true, previous_status: before.status, status: after.status, note_added: !!note });
    }),
  );

  server.registerTool(
    'add_order_note',
    {
      title: 'Add order note',
      description: 'Adds a note to an order. A private note is only seen by staff; a customer note is emailed to the customer. Confirm customer notes with the user first.',
      inputSchema: z.object({
        order_id: z.number().int().positive(),
        note: z.string().min(1),
        notify_customer: z.boolean().optional().describe('Email the note to the customer (default false)'),
      }),
      annotations: { ...WRITE, idempotentHint: false },
    },
    safe(async ({ order_id, note, notify_customer = false }) => {
      const n = await woo.post(`orders/${order_id}/notes`, { note, customer_note: notify_customer });
      return ok({ order_id, note_id: n.id, emailed_to_customer: notify_customer });
    }),
  );

  const target = (product_id, variation_id) => (variation_id ? `products/${product_id}/variations/${variation_id}` : `products/${product_id}`);

  server.registerTool(
    'update_stock',
    {
      title: 'Set stock quantity',
      description: 'Sets the stock quantity of a product or variation (and turns on stock management for it). Use the IDs from list_products or low_stock. Confirm with the user first.',
      inputSchema: z.object({
        product_id: z.number().int().positive(),
        variation_id: z.number().int().positive().optional(),
        quantity: z.number().int(),
      }),
      annotations: WRITE,
    },
    safe(async ({ product_id, variation_id, quantity }) => {
      const before = await woo.get(target(product_id, variation_id));
      const after = await woo.put(target(product_id, variation_id), { manage_stock: true, stock_quantity: quantity });
      return ok({
        product_id, variation_id, name: before.name || after.name,
        previous_quantity: before.manage_stock ? before.stock_quantity : null,
        quantity: after.stock_quantity, stock_status: after.stock_status,
      });
    }),
  );

  server.registerTool(
    'update_price',
    {
      title: 'Change price',
      description: 'Changes the regular price and/or sale price of a product or variation. Pass sale_price as null to end a sale. Confirm with the user first.',
      inputSchema: z.object({
        product_id: z.number().int().positive(),
        variation_id: z.number().int().positive().optional(),
        regular_price: z.number().nonnegative().optional(),
        sale_price: z.number().nonnegative().nullable().optional(),
      }),
      annotations: WRITE,
    },
    safe(async ({ product_id, variation_id, regular_price, sale_price }) => {
      if (regular_price === undefined && sale_price === undefined) return fail('Give a regular_price, a sale_price, or both.');
      const before = await woo.get(target(product_id, variation_id));
      const regular = regular_price ?? num(before.regular_price);
      if (sale_price !== undefined && sale_price !== null && sale_price >= regular) {
        return fail(`The sale price (${sale_price}) must be lower than the regular price (${regular}).`);
      }
      const body = {};
      if (regular_price !== undefined) body.regular_price = String(regular_price);
      if (sale_price !== undefined) body.sale_price = sale_price === null ? '' : String(sale_price);
      const after = await woo.put(target(product_id, variation_id), body);
      return ok({
        product_id, variation_id, name: before.name || after.name,
        previous: { regular_price: num(before.regular_price), sale_price: before.sale_price ? num(before.sale_price) : null },
        now: { regular_price: num(after.regular_price), sale_price: after.sale_price ? num(after.sale_price) : null, price: num(after.price) },
      });
    }),
  );

  return server;
}
