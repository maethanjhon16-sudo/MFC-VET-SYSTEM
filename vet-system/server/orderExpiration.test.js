import test from 'node:test';
import assert from 'node:assert/strict';
import { expirePendingOrders } from './orderExpiration.js';

function createPool(orders, failOnInventoryUpdate = false) {
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: null, rows: [] };
      if (sql.includes('SELECT id, stock_reserved')) return { rowCount: orders.length, rows: orders };
      if (sql.includes('UPDATE orders')) return { rowCount: 1, rows: [{ id: params[0] }] };
      if (sql.includes('FROM order_items')) {
        return { rowCount: 1, rows: [{ product_id: 'dog-food', quantity: 2 }] };
      }
      if (sql.includes('INSERT INTO inventory_stock')) {
        if (failOnInventoryUpdate) throw new Error('inventory write failed');
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in test: ${sql}`);
    },
    release() {
      calls.push({ sql: 'RELEASE', params: [] });
    },
  };
  return { calls, connect: async () => client };
}

test('expires old pending orders and restores stock only for reserved orders', async () => {
  const pool = createPool([
    { id: 'reserved-order', stock_reserved: true },
    { id: 'unreserved-order', stock_reserved: false },
  ]);

  assert.equal(await expirePendingOrders(pool), 2);

  const sql = pool.calls.map((call) => call.sql);
  assert.match(sql[1], /created_at <= now\(\) - interval '48 hours'/);
  assert.match(sql[1], /FOR UPDATE SKIP LOCKED/);
  assert.equal(sql.filter((query) => query.includes('FROM order_items')).length, 1);
  assert.equal(sql.filter((query) => query.includes('INSERT INTO inventory_stock')).length, 1);
  assert.equal(sql.filter((query) => query.includes('UPDATE orders')).length, 2);
  assert.equal(sql[sql.length - 2], 'COMMIT');
  assert.equal(sql[sql.length - 1], 'RELEASE');
});

test('rolls back expiration and inventory together if stock restoration fails', async () => {
  const pool = createPool([{ id: 'reserved-order', stock_reserved: true }], true);

  await assert.rejects(() => expirePendingOrders(pool), /inventory write failed/);
  assert.ok(pool.calls.some((call) => call.sql === 'ROLLBACK'));
  assert.equal(pool.calls[pool.calls.length - 1].sql, 'RELEASE');
});
