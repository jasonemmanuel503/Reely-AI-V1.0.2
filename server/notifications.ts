import crypto from 'node:crypto';
import * as webpush from 'web-push';
import { db } from './db.ts';
import { emitUserNotificationEvent } from './jobEvents.ts';

export type NotificationJobKind = 'generate_reel' | 'render_video';

export interface CompletionNotificationEvent {
  userId: string;
  projectId: string;
  projectTitle: string;
  jobId: string;
  jobType: NotificationJobKind;
  status: 'completed' | 'failed';
  errorKey?: string | null;
}

export interface NotificationChannel {
  readonly name: string;
  send(event: CompletionNotificationEvent): Promise<void>;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapid: VapidKeys | null = null;

export function getOrCreateVapidKeys(): VapidKeys {
  if (cachedVapid) return cachedVapid;

  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject =
    (process.env.VAPID_SUBJECT || '').trim() ||
    (process.env.APP_URL ? `mailto:support@${new URL(process.env.APP_URL).hostname}` : 'mailto:support@reely.ai');

  if (envPub && envPriv) {
    cachedVapid = { publicKey: envPub, privateKey: envPriv, subject };
    webpush.setVapidDetails(subject, envPub, envPriv);
    return cachedVapid;
  }

  const pubRow = db.prepare("SELECT value FROM app_settings WHERE key = 'vapid_public_key'").get() as
    | { value?: string }
    | undefined;
  const privRow = db.prepare("SELECT value FROM app_settings WHERE key = 'vapid_private_key'").get() as
    | { value?: string }
    | undefined;

  if (pubRow?.value && privRow?.value) {
    cachedVapid = { publicKey: pubRow.value, privateKey: privRow.value, subject };
    webpush.setVapidDetails(subject, cachedVapid.publicKey, cachedVapid.privateKey);
    return cachedVapid;
  }

  const generated = webpush.generateVAPIDKeys();
  const upsert = db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
  upsert.run('vapid_public_key', generated.publicKey);
  upsert.run('vapid_private_key', generated.privateKey);

  cachedVapid = {
    publicKey: generated.publicKey,
    privateKey: generated.privateKey,
    subject,
  };
  webpush.setVapidDetails(subject, cachedVapid.publicKey, cachedVapid.privateKey);
  return cachedVapid;
}

export function getVapidPublicKey(): string {
  return getOrCreateVapidKeys().publicKey;
}

function formatNotificationContent(event: CompletionNotificationEvent): {
  kind: 'job_completed' | 'job_failed' | 'render_completed' | 'render_failed';
  title: string;
  body: string;
  url: string;
} {
  const safeTitle = (event.projectTitle || 'Your reel').slice(0, 80);
  if (event.jobType === 'render_video') {
    if (event.status === 'completed') {
      return {
        kind: 'render_completed',
        title: 'MP4 export ready',
        body: `"${safeTitle}" finished rendering and is ready to download.`,
        url: `/projects/${event.projectId}`,
      };
    }
    return {
      kind: 'render_failed',
      title: 'MP4 export failed',
      body: `"${safeTitle}" could not finish rendering. Your credits were refunded.`,
      url: `/projects/${event.projectId}`,
    };
  }

  if (event.status === 'completed') {
    return {
      kind: 'job_completed',
      title: 'Your video is ready',
      body: `"${safeTitle}" finished generating while you were away.`,
      url: `/projects/${event.projectId}`,
    };
  }
  return {
    kind: 'job_failed',
    title: 'Generation interrupted',
    body: `"${safeTitle}" could not complete. Your credits have been refunded.`,
    url: `/projects/${event.projectId}`,
  };
}

export class InAppNotificationChannel implements NotificationChannel {
  public readonly name = 'in_app';

  async send(event: CompletionNotificationEvent): Promise<void> {
    const now = new Date().toISOString();
    const content = formatNotificationContent(event);

    // Avoid duplicate notifications for the same job + kind
    const existing = db
      .prepare('SELECT id FROM notifications WHERE user_id = ? AND job_id = ? AND kind = ? LIMIT 1')
      .get(event.userId, event.jobId, content.kind);
    if (!existing) {
      db.prepare(
        `INSERT INTO notifications (id, user_id, project_id, job_id, kind, title, body, read_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(
        crypto.randomUUID(),
        event.userId,
        event.projectId,
        event.jobId,
        content.kind,
        content.title,
        content.body,
        now,
      );
    }

    if (event.status === 'completed') {
      db.prepare('UPDATE projects SET completed_unseen = 1, updated_at = ? WHERE id = ? AND user_id = ?').run(
        now,
        event.projectId,
        event.userId,
      );
    }

    const unreadCount = (
      db
        .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND read_at IS NULL')
        .get(event.userId) as { c: number }
    ).c;

    emitUserNotificationEvent(event.userId, {
      kind: content.kind,
      projectId: event.projectId,
      jobId: event.jobId,
      title: content.title,
      body: content.body,
      unreadCount,
      createdAt: now,
    });
  }
}

export class WebPushNotificationChannel implements NotificationChannel {
  public readonly name = 'web_push';

  async send(event: CompletionNotificationEvent): Promise<void> {
    const subs = db
      .prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?')
      .all(event.userId) as Array<{ id: string; endpoint: string; p256dh: string; auth: string }>;

    if (subs.length === 0) return;

    const vapid = getOrCreateVapidKeys();
    const content = formatNotificationContent(event);
    const payload = JSON.stringify({
      title: content.title,
      body: content.body,
      url: content.url,
      projectId: event.projectId,
    });

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            {
              TTL: 60 * 60,
              vapidDetails: {
                subject: vapid.subject,
                publicKey: vapid.publicKey,
                privateKey: vapid.privateKey,
              },
            },
          );
        } catch (err: any) {
          const statusCode = Number(err?.statusCode ?? 0);
          if (statusCode === 404 || statusCode === 410) {
            db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
          } else {
            console.warn(`[web-push] delivery failed for sub ${sub.id}:`, err?.message || err);
          }
        }
      }),
    );
  }
}

/**
 * Future channels (EmailNotificationChannel, WhatsAppNotificationChannel) can implement
 * NotificationChannel and register here without changing pipeline or renderer callers.
 */
const registeredChannels: NotificationChannel[] = [
  new InAppNotificationChannel(),
  new WebPushNotificationChannel(),
];

export function registerNotificationChannel(channel: NotificationChannel): void {
  if (!registeredChannels.some((c) => c.name === channel.name)) {
    registeredChannels.push(channel);
  }
}

export function getRegisteredNotificationChannels(): readonly NotificationChannel[] {
  return registeredChannels;
}

export async function dispatchJobCompletionNotification(
  event: CompletionNotificationEvent,
): Promise<void> {
  await Promise.allSettled(
    registeredChannels.map(async (channel) => {
      try {
        await channel.send(event);
      } catch (err) {
        console.warn(`[notifications] channel ${channel.name} error:`, err);
      }
    }),
  );
}

export function isValidPushEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith('.local')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function listUserNotifications(userId: string, limit = 20) {
  const rows = db
    .prepare(
      `SELECT id, user_id, project_id, job_id, kind, title, body, read_at, created_at
       FROM notifications
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(userId, Math.max(1, Math.min(50, limit))) as Array<{
    id: string;
    user_id: string;
    project_id: string | null;
    job_id: string | null;
    kind: string;
    title: string;
    body: string;
    read_at: string | null;
    created_at: string;
  }>;

  const unreadCount = (
    db
      .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND read_at IS NULL')
      .get(userId) as { c: number }
  ).c;

  const unseenProjectsCount = (
    db
      .prepare("SELECT COUNT(*) as c FROM projects WHERE user_id = ? AND completed_unseen = 1 AND status = 'ready'")
      .get(userId) as { c: number }
  ).c;

  return {
    items: rows,
    unreadCount,
    unseenProjectsCount,
  };
}

export function markProjectSeenForUser(userId: string, projectId: string): void {
  const now = new Date().toISOString();
  db.prepare('UPDATE projects SET completed_unseen = 0 WHERE id = ? AND user_id = ?').run(
    projectId,
    userId,
  );
  db.prepare(
    'UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE user_id = ? AND project_id = ? AND read_at IS NULL',
  ).run(now, userId, projectId);
  const unreadCount = (
    db
      .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND read_at IS NULL')
      .get(userId) as { c: number }
  ).c;
  emitUserNotificationEvent(userId, {
    kind: 'unread_changed',
    projectId,
    unreadCount,
    createdAt: now,
  });
}

export function markAllNotificationsReadForUser(userId: string, notificationIds?: string[]): number {
  const now = new Date().toISOString();
  let changed = 0;
  if (notificationIds && notificationIds.length > 0) {
    const stmt = db.prepare(
      'UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL',
    );
    for (const id of notificationIds) {
      changed += stmt.run(now, id, userId).changes;
    }
  } else {
    changed = db
      .prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(now, userId).changes;
    db.prepare('UPDATE projects SET completed_unseen = 0 WHERE user_id = ? AND completed_unseen = 1').run(
      userId,
    );
  }
  const unreadCount = (
    db
      .prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ? AND read_at IS NULL')
      .get(userId) as { c: number }
  ).c;
  emitUserNotificationEvent(userId, {
    kind: 'unread_changed',
    projectId: '',
    unreadCount,
    createdAt: now,
  });
  return changed;
}
