import { createApp } from './src/app.js';

const basePort = Number(process.env.PORT || 3000);
const maxAttempts = 10;

const app = await createApp();

function listen(port, attempt = 0) {
  const server = app.listen(port, () => {
    console.log(`Dropzone Lite listening on http://localhost:${port}`);
  });

  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && !process.env.PORT && attempt < maxAttempts) {
      const nextPort = port + 1;
      console.warn(`Port ${port} is in use, trying ${nextPort}...`);
      listen(nextPort, attempt + 1);
      return;
    }

    if (err.code === 'EADDRINUSE') {
      console.error(
        `Port ${port} is already in use. Stop the other process or set PORT to a free port (example: PORT=3001 npm start).`,
      );
    } else {
      console.error('Server failed to start:', err);
    }
    process.exit(1);
  });

  server.once('listening', () => {
    const shutdown = (signal) => {
      console.log(`\n${signal} received, shutting down...`);
      server.close(() => process.exit(0));
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  });
}

listen(basePort);
