import type { Response } from 'express';
import { logger } from '../../config/logger';
import { subscriberRedis } from '../../redis/client';
import { REDIS_KEYS } from '../../redis/keys';

const CHANNEL_RE = /^order:([^:]+):events$/;

function formatSseEvent(eventName: string, data: string): string {
  return `event: ${eventName}\ndata: ${data}\n\n`;
}

export class TrackingBroker {
  private readonly clients = new Map<string, Set<Response>>();
  private started = false;
  private startPromise: Promise<void> | null = null;

  private readonly onPatternMessage = (
    _pattern: string,
    channel: string,
    message: string
  ): void => {
    const match = channel.match(CHANNEL_RE);
    if (!match || !match[1]) {
      return;
    }

    const orderId = match[1];
    const subscribers = this.clients.get(orderId);
    if (!subscribers || subscribers.size === 0) {
      return;
    }

    const payload = formatSseEvent('update', message);
    for (const res of Array.from(subscribers)) {
      if (res.writableEnded || res.destroyed) {
        this.removeClient(orderId, res);
        continue;
      }
      try {
        res.write(payload);
      } catch (err) {
        logger.warn({ err, orderId }, 'Failed writing SSE update; removing client');
        this.removeClient(orderId, res);
      }
    }
  };

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = (async () => {
      subscriberRedis.on('pmessage', this.onPatternMessage);
      try {
        await subscriberRedis.psubscribe(REDIS_KEYS.orderEventsPattern);
        this.started = true;
        logger.info({ pattern: REDIS_KEYS.orderEventsPattern }, 'SSE tracking broker subscribed');
      } catch (err) {
        subscriberRedis.off('pmessage', this.onPatternMessage);
        throw err;
      } finally {
        this.startPromise = null;
      }
    })();

    return this.startPromise;
  }

  subscribe(orderId: string, res: Response): () => void {
    let set = this.clients.get(orderId);
    if (!set) {
      set = new Set<Response>();
      this.clients.set(orderId, set);
    }
    set.add(res);

    let removed = false;
    return () => {
      if (removed) {
        return;
      }
      removed = true;
      this.removeClient(orderId, res);
    };
  }

  private removeClient(orderId: string, res: Response): void {
    const set = this.clients.get(orderId);
    if (!set) {
      return;
    }
    set.delete(res);
    if (set.size === 0) {
      this.clients.delete(orderId);
    }
  }

  getActiveClientCount(): number {
    let total = 0;
    for (const set of this.clients.values()) {
      total += set.size;
    }
    return total;
  }

  getActiveOrderCount(): number {
    return this.clients.size;
  }

  async close(): Promise<void> {
    for (const [orderId, set] of Array.from(this.clients.entries())) {
      for (const res of Array.from(set)) {
        try {
          if (!res.writableEnded) {
            res.end();
          }
        } catch (err) {
          logger.warn({ err, orderId }, 'Error ending SSE response during broker close');
        }
      }
    }
    this.clients.clear();

    subscriberRedis.off('pmessage', this.onPatternMessage);

    if (this.started) {
      this.started = false;
      try {
        if (subscriberRedis.status === 'ready') {
          await subscriberRedis.punsubscribe(REDIS_KEYS.orderEventsPattern);
        }
      } catch (err) {
        logger.warn({ err }, 'Error unsubscribing SSE tracking broker');
      }
    }
  }
}

export const trackingBroker = new TrackingBroker();
