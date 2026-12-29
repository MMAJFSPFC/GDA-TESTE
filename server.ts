import {inventoryRouter} from './server/routes/inventoryRoutes.ts';
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import { pool, isMemoryStore } from './server/postgresDocumentStore.ts';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { initDatabase, isDatabaseConnectionError } from './server/database.ts';
import { authAndConfigRouter } from './server/routes/authAndConfigRoutes.ts';
import { productRouter } from './server/routes/productRoutes.ts';
import { movementRouter } from './server/routes/movementRoutes.ts';
import { xmlImportRouter } from './server/routes/xmlImportRoutes.ts';
import { barcodeRouter } from './server/routes/barcodeRoutes.ts';
import { entryConferenceRouter } from './server/routes/entryConferenceRoutes.ts';
import { exitConferenceRouter } from './server/routes/exitConferenceRoutes.ts';
import { securityHeaders } from './server/httpSecurity.ts';

import { invoiceDeletionRouter } from './server/routes/invoiceDeletionRoutes.ts';

import {returnRouter} from './server/routes/returnRoutes.ts';
import {loadRouter} from './server/routes/loadRoutes.ts';

export const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders);
// Authentication bodies never need the larger XML batch allowance.
app.use('/api/auth', express.json({ limit: '16kb' }));
app.use(express.json({ limit: '15mb' }));

app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.use('/api', authAndConfigRouter);
app.use('/api', loadRouter);
app.use('/api', returnRouter);
app.use('/api', productRouter);
app.use('/api', movementRouter);
app.use('/api', xmlImportRouter);
app.use('/api', barcodeRouter);
app.use('/api', inventoryRouter);
app.use('/api', entryConferenceRouter);
app.use('/api', exitConferenceRouter);
app.use('/api', invoiceDeletionRouter);

// ==================== ERROR HANDLER & SERVER STARTUP ====================

app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (isDatabaseConnectionError(err)) {
    console.error('API Error (DB Connection):', err);
    res.status(503).json({
      error: 'Sem conexão com o banco de dados.',
      code: 'DB_UNAVAILABLE',
    });
    return;
  }
  const errObj = err as { statusCode?: number; blockingItems?: unknown };
  const statusCode =
    typeof errObj?.statusCode === 'number' && errObj.statusCode >= 400 && errObj.statusCode < 600
      ? errObj.statusCode
      : 500;
  if (statusCode >= 500) {
    console.error('API Error:', err);
  }
  // Driver/internal error messages may contain SQL, paths or implementation details.
  const message = statusCode >= 500 ? 'Erro interno do servidor.' : err instanceof Error ? err.message : 'Requisição inválida.';
  res.status(statusCode).json({
    error: message,
    ...(errObj?.blockingItems ? { blockingItems: errObj.blockingItems } : {}),
  });
});

async function startServer() {
  await initDatabase();

  const PORT =
    process.env.npm_lifecycle_event === 'dev' || isMemoryStore
      ? 3000
      : Number(process.env.PORT) || 3000;
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd =
    process.env.NODE_ENV === 'production' ||
    (process.env.npm_lifecycle_event !== 'dev' && fs.existsSync(path.join(distDir, 'index.html')));

  if (!isProd) {
    const hmrDisabled = process.env.DISABLE_HMR === 'true' || isMemoryStore;
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ...(hmrDisabled ? { hmr: false, ws: false } : {}),
      },
      appType: 'spa',
    });

    if (hmrDisabled) {
      app.get('/@vite/client', async (_req, res, next) => {
        try {
          const result = await vite.transformRequest('/@vite/client');
          if (!result) return next();
          const code = result.code
            .replace(
              'transport.connect(createHMRHandler(handleMessage));',
              '/* HMR disabled: WebSocket connection skipped */'
            )
            .replace(
              'else throw new SendBeforeConnectError("send was called before connect");',
              'else return;'
            )
            .replace(
              'else throw new SendBeforeConnectError("invoke was called before connect");',
              'else return;'
            )
            .replace(
              'ws.send(JSON.stringify(data));',
              'if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));'
            );
          res.status(200).type('application/javascript').send(code);
        } catch (err) {
          next(err);
        }
      });
    }

    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `ArmazémPro WMS rodando na porta ${PORT} (${isProd ? 'produção' : 'desenvolvimento'}) · ${isMemoryStore ? 'armazenamento em memória (preview)' : 'PostgreSQL local ativo'}`
    );
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    httpServer.close(() => { void pool.end().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(1), 25000).unref();
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) startServer().catch((err) => {
  console.error('Falha ao iniciar servidor:', err);
  process.exit(1);
});
