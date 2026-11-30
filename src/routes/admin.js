import { Router } from 'express';
import { pool } from '../db.js';
import { cleanString } from '../utils.js';

const router = Router();

router.get('/dashboard', async (_req, res, next) => {
  try {
    const [orders, appointments, customers, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status IN ('received','reviewing','awaiting_advance'))::int AS pending,
        COALESCE(SUM(total) FILTER (WHERE status <> 'cancelled'),0)::numeric AS sales
        FROM orders`),
      pool.query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'pending')::int AS pending FROM appointments WHERE appointment_date >= CURRENT_DATE`),
      pool.query('SELECT COUNT(*)::int AS total FROM customers'),
      pool.query(`SELECT 'order' AS kind, id, reference, status, total AS amount, created_at FROM orders
        UNION ALL SELECT 'appointment' AS kind, id, reference, status, NULL::numeric AS amount, created_at FROM appointments
        ORDER BY created_at DESC LIMIT 7`),
    ]);
    res.json({ orders: orders.rows[0], appointments: appointments.rows[0], customers: customers.rows[0], recent: recent.rows });
  } catch (error) { next(error); }
});

router.get('/orders', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT o.*, c.full_name, c.phone, c.email,
      COALESCE(json_agg(json_build_object('id', oi.id, 'product_name', oi.product_name, 'tone_model', oi.tone_model, 'quantity', oi.quantity, 'unit_price', oi.unit_price, 'line_total', oi.line_total)) FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
      FROM orders o JOIN customers c ON c.id = o.customer_id
      LEFT JOIN order_items oi ON oi.order_id = o.id
      GROUP BY o.id, c.id ORDER BY o.created_at DESC`);
    res.json(rows);
  } catch (error) { next(error); }
});

router.patch('/orders/:id', async (req, res, next) => {
  try {
    const allowed = ['received','reviewing','awaiting_advance','confirmed','preparing','in_transit','delivered','cancelled'];
    const status = cleanString(req.body.status, 30);
    const advanceAmount = Number(req.body.advanceAmount ?? 0);
    const advanceVerified = req.body.advanceVerified === true;
    const advanceReference = cleanString(req.body.advanceReference, 180) || null;
    const deliveryFee = req.body.deliveryFee === undefined ? null : Number(req.body.deliveryFee);
    if (!allowed.includes(status)) return res.status(400).json({ message: 'Estado de pedido inválido.' });
    if (!Number.isFinite(advanceAmount) || advanceAmount < 0) return res.status(400).json({ message: 'El anticipo debe ser un valor válido.' });
    if (deliveryFee !== null && (!Number.isFinite(deliveryFee) || deliveryFee < 0)) return res.status(400).json({ message: 'El costo de envío debe ser válido.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const currentResult = await client.query('SELECT id, status, subtotal, delivery_fee FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
      const current = currentResult.rows[0];
      if (!current) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'No se encontró el pedido.' });
      }
      if (current.status === 'cancelled' && status !== 'cancelled') {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Un pedido cancelado no se puede reactivar desde este panel.' });
      }
      const effectiveDeliveryFee = deliveryFee ?? Number(current.delivery_fee);
      if (advanceAmount > Number(current.subtotal) + effectiveDeliveryFee) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'El anticipo no puede ser mayor al total del pedido.' });
      }
      if (current.status !== 'cancelled' && status === 'cancelled') {
        await client.query(
          `UPDATE products p SET stock = p.stock + oi.quantity, updated_at = NOW()
           FROM order_items oi WHERE oi.product_id = p.id AND oi.order_id = $1`,
          [req.params.id]
        );
      }
      const result = await client.query(
        `UPDATE orders SET status = $1, advance_amount = $2, advance_verified = $3, advance_reference = $4,
          delivery_fee = $5, total = subtotal + $5, updated_at = NOW()
         WHERE id = $6 RETURNING *`,
        [status, advanceAmount, advanceVerified, advanceReference, effectiveDeliveryFee, req.params.id]
      );
      await client.query('COMMIT');
      res.json(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) { next(error); }
});

router.get('/appointments', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT a.*, c.full_name, c.phone, c.email FROM appointments a
      JOIN customers c ON c.id = a.customer_id ORDER BY a.appointment_date DESC, a.appointment_time DESC`);
    res.json(rows);
  } catch (error) { next(error); }
});

router.patch('/appointments/:id', async (req, res, next) => {
  try {
    const allowed = ['pending','confirmed','completed','cancelled'];
    const status = cleanString(req.body.status, 20);
    if (!allowed.includes(status)) return res.status(400).json({ message: 'Estado de cita inválido.' });
    const result = await pool.query('UPDATE appointments SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *', [status, req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ message: 'No se encontró la cita.' });
    res.json(result.rows[0]);
  } catch (error) { next(error); }
});

router.get('/products', async (_req, res, next) => {
  try { const { rows } = await pool.query('SELECT * FROM products ORDER BY created_at DESC'); res.json(rows); }
  catch (error) { next(error); }
});

router.post('/products', async (req, res, next) => {
  try {
    const { name, description = '', category = 'Belleza', toneModel = '', price, stock = 0, imageUrl = '', available = true } = req.body;
    const amount = Number(price); const inventory = Number(stock);
    if (!cleanString(name, 160) || !Number.isFinite(amount) || amount < 0 || !Number.isInteger(inventory) || inventory < 0) return res.status(400).json({ message: 'Revisa nombre, precio e inventario.' });
    const { rows } = await pool.query(`INSERT INTO products (name, description, category, tone_model, price, stock, image_url, available)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [cleanString(name,160), cleanString(description,1000), cleanString(category,100), cleanString(toneModel,120) || null, amount, inventory, cleanString(imageUrl,1000) || null, Boolean(available)]);
    res.status(201).json(rows[0]);
  } catch (error) { next(error); }
});

router.put('/products/:id', async (req, res, next) => {
  try {
    const { name, description = '', category = 'Belleza', toneModel = '', price, stock = 0, imageUrl = '', available = true } = req.body;
    const amount = Number(price); const inventory = Number(stock);
    if (!cleanString(name,160) || !Number.isFinite(amount) || amount < 0 || !Number.isInteger(inventory) || inventory < 0) return res.status(400).json({ message: 'Revisa nombre, precio e inventario.' });
    const { rows } = await pool.query(`UPDATE products SET name=$1, description=$2, category=$3, tone_model=$4, price=$5, stock=$6, image_url=$7, available=$8, updated_at=NOW()
      WHERE id=$9 RETURNING *`, [cleanString(name,160), cleanString(description,1000), cleanString(category,100), cleanString(toneModel,120) || null, amount, inventory, cleanString(imageUrl,1000) || null, Boolean(available), req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'No se encontró el producto.' });
    res.json(rows[0]);
  } catch (error) { next(error); }
});

router.delete('/products/:id', async (req, res, next) => {
  try {
    const { rows } = await pool.query('UPDATE products SET available=FALSE, updated_at=NOW() WHERE id=$1 RETURNING id', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'No se encontró el producto.' });
    res.json({ message: 'Producto desactivado.' });
  } catch (error) { next(error); }
});

router.get('/services', async (_req, res, next) => {
  try { const { rows } = await pool.query('SELECT * FROM services ORDER BY created_at DESC'); res.json(rows); }
  catch (error) { next(error); }
});

router.post('/services', async (req, res, next) => {
  try {
    const { name, description = '', durationMinutes = 60, price, available = true } = req.body;
    const minutes = Number(durationMinutes); const amount = Number(price);
    if (!cleanString(name,160) || !Number.isInteger(minutes) || minutes < 1 || !Number.isFinite(amount) || amount < 0) return res.status(400).json({ message: 'Revisa nombre, duración y precio.' });
    const { rows } = await pool.query('INSERT INTO services (name,description,duration_minutes,price,available) VALUES ($1,$2,$3,$4,$5) RETURNING *', [cleanString(name,160),cleanString(description,1000),minutes,amount,Boolean(available)]);
    res.status(201).json(rows[0]);
  } catch (error) { next(error); }
});

router.put('/services/:id', async (req, res, next) => {
  try {
    const { name, description = '', durationMinutes = 60, price, available = true } = req.body;
    const minutes = Number(durationMinutes); const amount = Number(price);
    if (!cleanString(name,160) || !Number.isInteger(minutes) || minutes < 1 || !Number.isFinite(amount) || amount < 0) return res.status(400).json({ message: 'Revisa nombre, duración y precio.' });
    const { rows } = await pool.query('UPDATE services SET name=$1,description=$2,duration_minutes=$3,price=$4,available=$5,updated_at=NOW() WHERE id=$6 RETURNING *', [cleanString(name,160),cleanString(description,1000),minutes,amount,Boolean(available),req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'No se encontró el servicio.' });
    res.json(rows[0]);
  } catch (error) { next(error); }
});

router.delete('/services/:id', async (req, res, next) => {
  try {
    const { rows } = await pool.query('UPDATE services SET available=FALSE,updated_at=NOW() WHERE id=$1 RETURNING id', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ message: 'No se encontró el servicio.' });
    res.json({ message: 'Servicio desactivado.' });
  } catch (error) { next(error); }
});

router.get('/settings', async (_req, res, next) => {
  try { const { rows } = await pool.query('SELECT key,value FROM settings'); res.json(Object.fromEntries(rows.map((row) => [row.key,row.value]))); }
  catch (error) { next(error); }
});

router.put('/settings', async (req, res, next) => {
  try {
    const allowed = ['salon_name','delivery_fee','delivery_coverage'];
    const entries = Object.entries(req.body).filter(([key]) => allowed.includes(key));
    if (entries.length === 0) return res.status(400).json({ message: 'No hay ajustes válidos para guardar.' });
    for (const [key, rawValue] of entries) {
      const value = cleanString(String(rawValue ?? ''), 500);
      if (key === 'delivery_fee' && (!Number.isFinite(Number(value)) || Number(value) < 0)) return res.status(400).json({ message: 'El costo de envío debe ser un número igual o mayor a cero.' });
      await pool.query('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()', [key,value]);
    }
    const { rows } = await pool.query('SELECT key,value FROM settings');
    res.json(Object.fromEntries(rows.map((row) => [row.key,row.value])));
  } catch (error) { next(error); }
});

export default router;
