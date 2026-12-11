import { db } from '../../db/db.ts';
import { nowIso } from '../../lib/dates.ts';

export type NotificationType = 'payment' | 'transfer' | 'interest' | 'card' | 'security' | 'admin' | 'risk' | 'banking';

/**
 * In-app notifications. An email/push adapter can be attached later; until then
 * nothing leaves the server, so no financial data is sent to third parties.
 */
export function notify(userId: number, type: NotificationType, title: string, body: string, link?: string): void {
  db().run('INSERT INTO notifications (user_id, type, title, body, link, created_at) VALUES (?,?,?,?,?,?)', userId, type, title, body, link ?? null, nowIso());
}

export function notifyAdmins(type: NotificationType, title: string, body: string, link?: string): void {
  for (const a of db().all<{ id: number }>("SELECT id FROM users WHERE role = 'admin' AND status = 'active'")) {
    notify(a.id, type, title, body, link);
  }
}

export function listNotifications(userId: number, limit = 50) {
  return db().all<any>('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit);
}

export function unreadCount(userId: number): number {
  return db().scalar<number>('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read_at IS NULL', userId) ?? 0;
}

export function markAllRead(userId: number): void {
  db().run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', nowIso(), userId);
}
