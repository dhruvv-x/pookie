import { logger } from '../config/logger';
import { releaseDue } from './scheduled';
import type { ReleaseDeps } from './scheduled';

const FINISHED_KEEP_DAYS = 7;
const PURGE_EVERY_TICKS = 240;

/**
 * Polls MongoDB for due scheduled messages. The items live in the database, so a restart loses nothing, and the
 * claim is atomic, so several server instances never send the same item twice.
 */
export function startScheduler(deps: ReleaseDeps, intervalMs = 15_000): { stop(): void; tick(): Promise<void> } {
  let running = false;
  let ticks = 0;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await releaseDue(deps);
      if (ticks++ % PURGE_EVERY_TICKS === 0) {
        await deps.scheduled.purgeFinished(new Date(Date.now() - FINISHED_KEEP_DAYS * 86_400_000));
      }
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'scheduler tick failed');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  void tick();
  return { stop: () => clearInterval(timer), tick };
}
