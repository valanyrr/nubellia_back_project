import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { pool } from '../db.js';
import { cleanString, makeReference } from '../utils.js';

const router = Router();

const appointmentLookupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Has realizado demasiadas consultas. Intenta nuevamente en unos minutos.' },
});

router.get('/catalog', async (_req, res, next) => {
  try {
    const [products, services] = await Promise.all([
      pool.query('SELECT id, name, description, category, tone_model, price, stock, image_url FROM products WHERE available = TRUE AND stock > 0 ORDER BY category, name'),
      pool.query('SELECT id, name, description, duration_minutes, price FROM services WHERE available = TRUE ORDER BY name'),
    ]);
    res.json({ products: products.rows, services: services.rows });
  } catch (error) { next(error); }
});

router.get('/settings', async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT key, value FROM settings');
    res.json(Object.fromEntries(rows.map((row) => [row.key, row.value])));
  } catch (error) { next(error); }
});

router.post('/orders', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const name = cleanString(req.body.name, 160);
    const phone = cleanString(req.body.phone, 30);
    const email = cleanString(req.body.email, 180) || null;
    const address = cleanString(req.body.address, 500);
    const city = cleanString(req.body.city, 120);
    const note = cleanString(req.body.note, 1000);
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!name || !phone || !address || !city || items.length === 0) {
      return res.status(400).json({ message: 'Completa nombre, teléfono, dirección, ciudad y al menos un producto.' });
    }
    if (items.length > 20) return res.status(400).json({ message: 'El pedido supera el máximo de 20 productos diferentes.' });

    await client.query('BEGIN');
    const customerResult = await client.query(
      `INSERT INTO customers (full_name, phone, email) VALUES ($1,$2,$3)
       ON CONFLICT (phone) DO UPDATE SET full_name = EXCLUDED.full_name, email = EXCLUDED.email, updated_at = NOW()
       RETURNING id`, [name, phone, email]
    );
    const customerId = customerResult.rows[0].id;
    let subtotal = 0;
    const normalized = [];
    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);
      if (!Number.isInteger(productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        throw Object.assign(new Error('Hay un producto o cantidad inválida en el pedido.'), { status: 400 });
      }
      const result = await client.query('SELECT id, name, tone_model, price, stock FROM products WHERE id = $1 AND available = TRUE FOR UPDATE', [productId]);
      const product = result.rows[0];
      if (!product) throw Object.assign(new Error('Uno de los productos ya no está disponible.'), { status: 400 });
      if (product.stock < quantity) throw Object.assign(new Error(`No hay suficiente inventario de ${product.name}.`), { status: 400 });
      const price = Number(product.price);
      subtotal += price * quantity;
      normalized.push({ ...product, quantity, price });
    }
    const setting = await client.query("SELECT value FROM settings WHERE key = 'delivery_fee'");
    const deliveryFee = Math.max(0, Number(setting.rows[0]?.value || 0));
    const total = subtotal + deliveryFee;
    const reference = makeReference('PED');
    const orderResult = await client.query(
      `INSERT INTO orders (reference, customer_id, subtotal, delivery_fee, total, delivery_address, delivery_city, customer_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, reference, subtotal, delivery_fee, total, status, created_at`,
      [reference, customerId, subtotal, deliveryFee, total, address, city, note || null]
    );
    const order = orderResult.rows[0];
    for (const item of normalized) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, product_name, tone_model, quantity, unit_price, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [order.id, item.id, item.name, item.tone_model, item.quantity, item.price, item.price * item.quantity]
      );
      await client.query('UPDATE products SET stock = stock - $1, updated_at = NOW() WHERE id = $2', [item.quantity, item.id]);
    }
    await client.query('COMMIT');
    res.status(201).json({ message: 'Tu solicitud fue recibida.', order: { ...order, subtotal: Number(order.subtotal), delivery_fee: Number(order.delivery_fee), total: Number(order.total) } });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

router.get('/appointments/:reference', appointmentLookupLimiter, async (req, res, next) => {
  try {
    const reference = cleanString(req.params.reference, 17).toUpperCase();
    if (!/^CIT-\d{6}-[A-F0-9]{6}$/.test(reference)) {
      return res.status(400).json({ message: 'El número de referencia no tiene un formato válido. Revisa que esté escrito correctamente.' });
    }

    const { rows } = await pool.query(
      `SELECT reference, service_name, appointment_date::text AS appointment_date,
        TO_CHAR(appointment_time, 'HH24:MI') AS appointment_time, status
       FROM appointments WHERE reference = $1 LIMIT 1`,
      [reference]
    );
    if (!rows[0]) return res.status(404).json({ message: 'No encontramos una cita con ese número de referencia. Verifica el código e inténtalo nuevamente.' });

    res.json({ appointment: rows[0] });
  } catch (error) { next(error); }
});

router.post('/appointments', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const name = cleanString(req.body.name, 160);
    const phone = cleanString(req.body.phone, 30);
    const email = cleanString(req.body.email, 180) || null;
    const serviceId = Number(req.body.serviceId);
    const date = cleanString(req.body.date, 10);
    const time = cleanString(req.body.time, 5);
    const notes = cleanString(req.body.notes, 1000);
    if (!name || !phone || !Number.isInteger(serviceId) || !date || !time) {
      return res.status(400).json({ message: 'Completa tus datos, selecciona un servicio y elige fecha y hora.' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      return res.status(400).json({ message: 'La fecha o la hora no tienen un formato válido.' });
    }
    const todayInHonduras = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Tegucigalpa' }).format(new Date());
    if (date < todayInHonduras) return res.status(400).json({ message: 'No puedes reservar una fecha anterior a hoy.' });

    await client.query('BEGIN');
    const serviceResult = await client.query('SELECT id, name FROM services WHERE id = $1 AND available = TRUE', [serviceId]);
    if (!serviceResult.rows[0]) throw Object.assign(new Error('El servicio seleccionado no está disponible.'), { status: 400 });
    const customerResult = await client.query(
      `INSERT INTO customers (full_name, phone, email) VALUES ($1,$2,$3)
       ON CONFLICT (phone) DO UPDATE SET full_name = EXCLUDED.full_name, email = EXCLUDED.email, updated_at = NOW()
       RETURNING id`, [name, phone, email]
    );
    const reference = makeReference('CIT');
    const result = await client.query(
      `INSERT INTO appointments (reference, customer_id, service_id, service_name, appointment_date, appointment_time, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, reference, service_name, appointment_date, appointment_time, status`,
      [reference, customerResult.rows[0].id, serviceId, serviceResult.rows[0].name, date, time, notes || null]
    );
    await client.query('COMMIT');
    res.status(201).json({ message: 'Tu solicitud de cita fue recibida. El salón confirmará la disponibilidad.', appointment: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
});

export default router;
