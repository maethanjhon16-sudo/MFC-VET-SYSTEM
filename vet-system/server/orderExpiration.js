export async function expirePendingOrders(pool) {
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const ordersResult = await client.query(
      `SELECT id, stock_reserved
       FROM orders
       WHERE status = 'pending'
         AND created_at <= now() - interval '48 hours'
       ORDER BY created_at ASC
       LIMIT 50
       FOR UPDATE SKIP LOCKED`,
    );

    let expiredCount = 0;
    for (const order of ordersResult.rows) {
      const updateResult = await client.query(
        `UPDATE orders
         SET status = 'cancelled', stock_reserved = false, updated_by = NULL, updated_at = now()
         WHERE id = $1 AND status = 'pending'
         RETURNING id`,
        [order.id],
      );
      if (!updateResult.rowCount) continue;

      if (order.stock_reserved) {
        const itemsResult = await client.query(
          `SELECT product_id, SUM(quantity)::integer AS quantity
           FROM order_items
           WHERE order_id = $1
           GROUP BY product_id
           ORDER BY product_id`,
          [order.id],
        );
        for (const item of itemsResult.rows) {
          await client.query(
            `INSERT INTO inventory_stock (product_id, quantity, updated_by)
             VALUES ($1, $2, NULL)
             ON CONFLICT (product_id) DO UPDATE
               SET quantity = inventory_stock.quantity + EXCLUDED.quantity,
                   updated_by = NULL,
                   updated_at = now()`,
            [item.product_id, item.quantity],
          );
        }
      }
      expiredCount += 1;
    }

    await client.query('COMMIT');
    transactionOpen = false;
    return expiredCount;
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
