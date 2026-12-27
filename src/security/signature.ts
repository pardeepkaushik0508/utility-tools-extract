import { createHash, createHmac } from 'node:crypto';

/**
 * What a delivery signature covers: when it was made, which delivery it is, where it goes and every
 * byte of the body. integrations/utilitytools/extractIngest.cjs checks the same text.
 */
export function signDelivery(
  secret: string,
  request: { timestamp: number; deliveryId: string; path: string; body: string },
): string {
  const { timestamp, deliveryId, path, body } = request;
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const text = ['v1', timestamp, deliveryId, 'POST', path, bodyHash].join('\n');
  return `v1=${createHmac('sha256', secret).update(text).digest('hex')}`;
}
