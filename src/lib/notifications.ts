import { apiFetch } from './api.ts';
import type { NotificationsBundle } from '../shared/types.ts';

export type BrowserNotificationPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export function isWebNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

export function getBrowserNotificationPermission(): BrowserNotificationPermission {
  if (!isWebNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function getActivePushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function enablePushNotifications(
  vapidPublicKey?: string,
): Promise<{ permission: BrowserNotificationPermission; subscribed: boolean }> {
  if (!isWebNotificationSupported()) {
    return { permission: 'unsupported', subscribed: false };
  }

  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }
  if (permission !== 'granted') {
    return { permission, subscribed: false };
  }

  if (!isWebPushSupported()) {
    return { permission, subscribed: false };
  }

  try {
    let key = vapidPublicKey;
    if (!key) {
      const bundle = await apiFetch<NotificationsBundle>('/api/notifications');
      key = bundle.vapidPublicKey;
    }
    if (!key) {
      return { permission, subscribed: false };
    }

    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
    if (!reg || !('pushManager' in reg)) {
      return { permission, subscribed: false };
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
      });
    }

    const json = sub.toJSON();
    if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
      await apiFetch('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: {
            p256dh: json.keys.p256dh,
            auth: json.keys.auth,
          },
        }),
      });
      return { permission, subscribed: true };
    }
    return { permission, subscribed: false };
  } catch (err) {
    console.warn('[notifications] push subscribe skipped/failed:', err);
    return { permission, subscribed: false };
  }
}

export async function disablePushNotifications(): Promise<void> {
  try {
    const sub = await getActivePushSubscription();
    const endpoint = sub?.endpoint;
    if (sub) {
      await sub.unsubscribe().catch(() => {});
    }
    await apiFetch('/api/push/subscribe', {
      method: 'DELETE',
      body: JSON.stringify(endpoint ? { endpoint } : {}),
    });
  } catch (err) {
    console.warn('[notifications] disable push failed:', err);
  }
}

export function showForegroundJobNotification(title: string, body: string, projectId?: string) {
  if (!isWebNotificationSupported() || Notification.permission !== 'granted') return;
  try {
    new Notification(title, {
      body,
      icon: '/pwa-192x192.png',
      tag: projectId ? `reely-job-${projectId}` : 'reely-job',
    });
  } catch {
    // Some mobile browsers require ServiceWorkerRegistration.showNotification instead of window.Notification
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.getRegistration().then((reg) => {
        if (reg) {
          void reg.showNotification(title, {
            body,
            icon: '/pwa-192x192.png',
            tag: projectId ? `reely-job-${projectId}` : 'reely-job',
            data: { url: projectId ? `/projects/${projectId}` : '/', projectId },
          });
        }
      });
    }
  }
}
