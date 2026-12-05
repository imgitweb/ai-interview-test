import { Expo } from 'expo-server-sdk';
import { User } from './models.js';
import { logger } from './logger.js';

const expo = new Expo();

export async function notifyUser(userId: string, title: string, body: string, data: Record<string, unknown> = {}) {
  const user = await User.findById(userId).lean();
  const tokens = (user?.pushTokens ?? []).map((t) => t.token).filter((t): t is string => !!t && Expo.isExpoPushToken(t));
  if (!tokens.length) return;
  const messages = tokens.map((to) => ({ to, title, body, data, sound: 'default' as const }));
  for (const chunk of expo.chunkPushNotifications(messages)) {
    await expo.sendPushNotificationsAsync(chunk).catch((err) => logger.warn({ err }, 'push failed'));
  }
}
