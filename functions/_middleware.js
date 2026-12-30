import { isBlockedMetaCrawler, blockedMetaResponse } from '../worker/src/meta-crawler-policy.mjs';
// This is the normal crawler policy, not maintenance. No D1, no cache, no host assumptions.
export function onRequest(context) {
  if (isBlockedMetaCrawler(context.request)) return blockedMetaResponse();
  return context.next();
}
