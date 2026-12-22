import 'dotenv/config';
import { startDispatchWorkers } from './server/modules/dispatch/dispatch.worker.ts';
import { logger } from './server/lib/logger.ts';

logger.info('tomato_live_worker_booting');
const workers = startDispatchWorkers();
logger.info('tomato_live_worker_ready');

const shutdown = async (signal: string) => {
  logger.info('tomato_live_worker_shutting_down', { signal });
  await workers.stop();
  process.exit(0);
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
