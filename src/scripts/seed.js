import bcrypt from 'bcryptjs';
import { pool } from '../db.js';

const client = await pool.connect();
try {
  await client.query('BEGIN');
  const passwordHash = await bcrypt.hash('Belleza2026!', 12);
  await client.query(
    `INSERT INTO admins (name, email, password_hash)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO NOTHING`,
    ['Administración', 'admin@aura.hn', passwordHash]
  );

  const products = [
    ['Shampoo Reparación Intensiva', 'Limpieza suave para cabello procesado y reseco.', 'Cabello', 'Presentación 400 ml', 285, 12],
    ['Mascarilla Hidratante', 'Tratamiento nutritivo para dar suavidad y brillo.', 'Tratamientos', 'Presentación 300 ml', 320, 8],
    ['Aceite Capilar', 'Aceite ligero para puntas y control del frizz.', 'Cabello', '30 ml', 195, 15],
    ['Set de Brochas', 'Set básico para maquillaje de uso diario.', 'Maquillaje', '12 piezas', 450, 5],
  ];
  for (const item of products) {
    // Se consulta primero por nombre y luego se inserta. Esto evita reutilizar
    // el mismo parámetro ($1) en un SELECT con inferencias de tipo distintas.
    const existingProduct = await client.query(
      'SELECT 1 FROM products WHERE name = $1 LIMIT 1',
      [item[0]]
    );

    if (existingProduct.rowCount === 0) {
      await client.query(
        `INSERT INTO products (name, description, category, tone_model, price, stock)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        item
      );
    }
  }

  const services = [
    ['Corte y estilizado', 'Corte personalizado y acabado con secado.', 60, 350],
    ['Coloración', 'Aplicación de color. El precio final depende del largo y técnica.', 180, 1200],
    ['Manicure', 'Limpieza, cuidado y esmaltado tradicional.', 60, 250],
    ['Tratamiento capilar', 'Diagnóstico básico y tratamiento hidratante.', 90, 600],
  ];
  for (const item of services) {
    const existingService = await client.query(
      'SELECT 1 FROM services WHERE name = $1 LIMIT 1',
      [item[0]]
    );

    if (existingService.rowCount === 0) {
      await client.query(
        `INSERT INTO services (name, description, duration_minutes, price)
         VALUES ($1, $2, $3, $4)`,
        item
      );
    }
  }
  await client.query('COMMIT');
  console.log('Datos de demostración creados.');
  console.log('Usuario: admin@aura.hn | Contraseña: Belleza2026!');
} catch (error) {
  await client.query('ROLLBACK');
  console.error('Error creando datos de demostración:', error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
