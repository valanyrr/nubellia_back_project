
import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { pool } from './db.js';
import authRoutes from './routes/auth.js';
import publicRoutes from './routes/public.js';
import adminRoutes from './routes/admin.js';
import { requireAuth } from './middleware/auth.js';

const app = express();
const port = Number(process.env.PORT || 4000);

// Orígenes autorizados
const allowedOrigins = (
    process.env.CLIENT_ORIGIN ||
    'https://nubellia-front-project.vercel.app'
)
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(helmet());

app.use(cors({
    origin: allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '1mb' }));

app.get('/api/health', async (_req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok', database: 'connected' });
    } catch {
        res.status(503).json({
            status: 'error',
            database: 'disconnected'
        });
    }
});

app.use(
    '/api/auth',
    rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 20,
        standardHeaders: true,
        legacyHeaders: false
    }),
    authRoutes
);

app.use('/api/public', publicRoutes);
app.use('/api/admin', requireAuth, adminRoutes);

app.use((err, _req, res, _next) => {
    console.error(err);

    const status = Number(err.status) || 500;

    res.status(status).json({
        message: status < 500
            ? err.message
            : 'Ocurrió un error interno. Intenta nuevamente.'
    });
});

app.listen(port, '0.0.0.0', () => {
    console.log(`API del salón disponible en el puerto ${port}`);
});
