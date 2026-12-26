import { randomUUID } from 'node:crypto';
import { t } from '../i18n.ts';
import type { LobbyConnection } from './lobbyConnection.ts';
import type { LobbyMessage } from './lobbyProtocol.ts';

const REPLY_TIMEOUT_MS = 30_000;

interface Waiter {
  commands: string[];
  accepts(message: LobbyMessage): boolean;
  resolve(message: LobbyMessage): void;
  reject(error: Error): void;
}

/** Requests waiting for the server's answer: each takes the first message of its commands that it accepts. */
export class LobbyReplies {
  private readonly waiters = new Map<string, Waiter>();

  request(
    connection: Pick<LobbyConnection, 'send'>,
    request: LobbyMessage,
    commands: string[],
    timeoutMs = REPLY_TIMEOUT_MS,
    accepts: (message: LobbyMessage) => boolean = () => true,
  ): Promise<LobbyMessage> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(t('main.lobby.replyTimeout')));
      }, timeoutMs);
      this.waiters.set(id, {
        commands,
        accepts,
        resolve: (message) => {
          clearTimeout(timeout);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
      try {
        connection.send({ ...request, request_id: id });
      } catch (error) {
        this.reject(id, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** The broker echoes our id on failure. Legacy replies may have a new id assigned by the broker. */
  reject(requestId: unknown, error: Error): boolean {
    if (typeof requestId !== 'string') {
      return false;
    }
    const waiter = this.waiters.get(requestId);
    if (!waiter) {
      return false;
    }
    this.waiters.delete(requestId);
    waiter.reject(error);
    return true;
  }

  deliver(message: LobbyMessage): boolean {
    const target = typeof message.request_id === 'string' ? this.waiters.get(message.request_id) : undefined;
    // Only the new game service sends this reply and it echoes the host request id, even on a late refusal.
    if (!target && message.command === 'game_host_failed' && typeof message.request_id === 'string') {
      return false;
    }
    let awaited = false;
    for (const [id, waiter] of this.waiters) {
      if ((!target || target === waiter) && waiter.commands.includes(message.command) && waiter.accepts(message)) {
        this.waiters.delete(id);
        waiter.resolve(message);
        awaited = true;
      }
    }
    return awaited;
  }

  rejectAll(error: Error): void {
    for (const waiter of this.waiters.values()) {
      waiter.reject(error);
    }
    this.waiters.clear();
  }
}
