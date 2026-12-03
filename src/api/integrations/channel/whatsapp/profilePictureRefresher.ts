/**
 * Background lookup of WhatsApp profile pictures.
 *
 * The profile picture IQ can go unanswered by WhatsApp, and Baileys then waits for its query timeout (60 s).
 * When that wait happened inside `messages.upsert`, every following event of the instance waited too, because
 * events are processed one at a time. This class moves the lookup out of that path:
 *
 * - lookups run in the background, at most `concurrency` at a time, with at most `maxPending` waiting;
 *   when the waiting list is full the lookup is skipped (only the picture; messages are never affected);
 * - one lookup per JID at a time: a `refresh()` for a JID that is already queued or running shares it;
 * - only the URL is persisted, and only when the lookup returned one, so a timeout or failure keeps the stored
 *   picture;
 * - a lookup that started before the last persisted one never overwrites it (`canWrite`);
 * - callers never wait for a lookup: `refresh()` only schedules it.
 *
 * One instance per WhatsApp instance, so tasks never touch other instances. Nothing here throws or rejects.
 */

export type ProfilePictureSource = 'messages.upsert' | 'contacts.update';

export type ProfilePictureOutcome = 'success' | 'empty' | 'timeout' | 'error';

interface ProfilePictureResult {
  url: string | null;
  outcome: ProfilePictureOutcome;
  durationMs: number;
}

export interface ProfilePictureLogger {
  info(value: any): void;
  warn(value: any): void;
  verbose(value: any): void;
  debug(value: any): void;
}

export interface ProfilePictureRefresherOptions {
  /** Returns the picture URL, or null/undefined when there is none. May throw. */
  fetchUrl: (remoteJid: string) => Promise<string | null | undefined>;
  /** Stores the URL for the contact of this instance. May throw. */
  persistUrl: (remoteJid: string, url: string) => Promise<void>;
  logger: ProfilePictureLogger;
  concurrency?: number;
  maxPending?: number;
  now?: () => number;
}

interface Task {
  remoteJid: string;
  sources: Set<ProfilePictureSource>;
  ref?: string;
  coalesced: number;
  enqueuedAt: number;
}

export const PROFILE_PICTURE_CONCURRENCY = 2;
export const PROFILE_PICTURE_MAX_PENDING = 500;
/** Same value as Baileys' default query timeout; passed explicitly so a timeout surfaces as an error. */
export const PROFILE_PICTURE_LOOKUP_TIMEOUT_MS = 60_000;

const MAX_TRACKED_WRITES = 10_000;

export function jidType(jid?: string | null): string {
  if (!jid) return 'unknown';
  if (jid.endsWith('@lid')) return 'lid';
  if (jid.endsWith('@s.whatsapp.net')) return 'pn';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@broadcast')) return 'broadcast';
  if (jid.endsWith('@newsletter')) return 'newsletter';
  return 'other';
}

function isTimeoutError(error: any): boolean {
  return error?.output?.statusCode === 408 || /timed out/i.test(String(error?.message ?? ''));
}

export class ProfilePictureRefresher {
  private readonly tasks = new Map<string, Task>();
  private readonly waiting: Task[] = [];
  private readonly lastWriteStartedAt = new Map<string, number>();
  private running = 0;

  private readonly concurrency: number;
  private readonly maxPending: number;
  private readonly now: () => number;

  constructor(private readonly options: ProfilePictureRefresherOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? PROFILE_PICTURE_CONCURRENCY);
    this.maxPending = Math.max(0, options.maxPending ?? PROFILE_PICTURE_MAX_PENDING);
    this.now = options.now ?? (() => Date.now());
  }

  /** Lookups waiting for a slot. */
  public get pending(): number {
    return this.waiting.length;
  }

  /** Lookups in progress. */
  public get active(): number {
    return this.running;
  }

  /** Schedules a background lookup that stores the URL if one comes back. Returns at once; never throws. */
  public refresh(remoteJid: string, source: ProfilePictureSource, ref?: string): void {
    try {
      this.enqueue(remoteJid, source, ref);
    } catch (error) {
      this.options.logger.warn(`[profile-picture] refresh not scheduled jid=${remoteJid}: ${error?.message ?? error}`);
    }
  }

  /** False when a lookup that started later has already been stored for this JID. */
  public canWrite(remoteJid: string, startedAt: number | null): boolean {
    if (startedAt === null) return false;
    const last = this.lastWriteStartedAt.get(remoteJid);
    return last === undefined || startedAt >= last;
  }

  /** Records that the result of a lookup started at `startedAt` was stored for this JID. */
  public markWritten(remoteJid: string, startedAt: number | null): void {
    if (startedAt === null) return;
    const last = this.lastWriteStartedAt.get(remoteJid);
    if (last !== undefined && last > startedAt) return;

    this.lastWriteStartedAt.delete(remoteJid);
    this.lastWriteStartedAt.set(remoteJid, startedAt);

    if (this.lastWriteStartedAt.size > MAX_TRACKED_WRITES) {
      const oldest = this.lastWriteStartedAt.keys().next().value;
      this.lastWriteStartedAt.delete(oldest);
    }
  }

  private enqueue(remoteJid: string, source: ProfilePictureSource, ref?: string): void {
    if (!remoteJid) return;

    const existing = this.tasks.get(remoteJid);
    if (existing) {
      existing.sources.add(source);
      existing.coalesced++;
      this.options.logger.debug(
        `[profile-picture] coalesced jid=${remoteJid} jid_type=${jidType(remoteJid)} source=${source} ref=${ref ?? '-'}`,
      );
      return;
    }

    if (this.waiting.length >= this.maxPending) {
      this.options.logger.warn(
        `[profile-picture] skipped reason=queue_full jid=${remoteJid} jid_type=${jidType(remoteJid)} source=${source} ` +
          `ref=${ref ?? '-'} pending=${this.waiting.length} active=${this.running}`,
      );
      return;
    }

    const task: Task = {
      remoteJid,
      sources: new Set([source]),
      ref,
      coalesced: 0,
      enqueuedAt: this.now(),
    };

    this.tasks.set(remoteJid, task);
    this.waiting.push(task);
    this.options.logger.verbose(
      `[profile-picture] queued jid=${remoteJid} jid_type=${jidType(remoteJid)} source=${source} ref=${ref ?? '-'} ` +
        `pending=${this.waiting.length} active=${this.running}`,
    );

    this.drain();
  }

  private drain() {
    while (this.running < this.concurrency && this.waiting.length > 0) {
      const task = this.waiting.shift();
      this.running++;
      this.run(task).catch((error) =>
        this.options.logger.warn(
          `[profile-picture] unexpected failure jid=${task.remoteJid}: ${error?.message ?? error}`,
        ),
      );
    }
  }

  private async run(task: Task) {
    const startedAt = this.now();
    let result: ProfilePictureResult = { url: null, outcome: 'error', durationMs: 0 };
    let detail = '';
    let persisted = 'no';

    try {
      try {
        const value = await this.options.fetchUrl(task.remoteJid);
        const url = typeof value === 'string' && value.length > 0 ? value : null;
        result = { ...result, url, outcome: url ? 'success' : 'empty', durationMs: this.now() - startedAt };
      } catch (error) {
        result = {
          ...result,
          outcome: isTimeoutError(error) ? 'timeout' : 'error',
          durationMs: this.now() - startedAt,
        };
        detail = ` error="${String(error?.message ?? error).slice(0, 120)}"`;
      }

      if (result.url) {
        if (!this.canWrite(task.remoteJid, startedAt)) {
          persisted = 'stale';
        } else {
          try {
            await this.options.persistUrl(task.remoteJid, result.url);
            this.markWritten(task.remoteJid, startedAt);
            persisted = 'yes';
          } catch (error) {
            persisted = 'failed';
            detail += ` persist_error="${String(error?.message ?? error).slice(0, 120)}"`;
          }
        }
      }

      const line =
        `[profile-picture] lookup jid=${task.remoteJid} jid_type=${jidType(task.remoteJid)} ` +
        `source=${[...task.sources].join(',')} ref=${task.ref ?? '-'} outcome=${result.outcome} ` +
        `duration_ms=${result.durationMs} wait_ms=${startedAt - task.enqueuedAt} coalesced=${task.coalesced} ` +
        `persisted=${persisted} pending=${this.waiting.length} active=${this.running - 1}${detail}`;

      if (result.outcome === 'timeout' || result.outcome === 'error' || persisted === 'failed') {
        this.options.logger.warn(line);
      } else {
        this.options.logger.info(line);
      }
    } finally {
      this.tasks.delete(task.remoteJid);
      this.running--;
      this.drain();
    }
  }
}
