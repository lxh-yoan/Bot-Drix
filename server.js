import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import drixPortalRouter from './drix-portal-routes.js';

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = process.cwd();

const app = express();
app.set('trust proxy', 1);

app.use('/api/drix', drixPortalRouter);

app.get(['/', '/index.html'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const file = path.resolve(ROOT_DIR, 'index.html');
  if (!fs.existsSync(file)) {
    res.status(404).send('index.html no encontrado.');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.sendFile(file);
});

app.get('/styles.css', (_req, res) => {
  const file = path.resolve(ROOT_DIR, 'styles.css');
  if (!fs.existsSync(file)) {
    res.status(404).send('styles.css no encontrado.');
    return;
  }
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.sendFile(file);
});

app.get('/app.js', (_req, res) => {
  const file = path.resolve(ROOT_DIR, 'app.js');
  if (!fs.existsSync(file)) {
    res.status(404).send('app.js no encontrado.');
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.sendFile(file);
});

app.use((_req, res) => {
  res.status(404).send('Ruta no encontrada.');
});

if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`DRIX Portal activo en http://0.0.0.0:${PORT}`);
  });
}

export default app;
