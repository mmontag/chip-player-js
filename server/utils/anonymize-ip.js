const crypto = require('crypto');

/**
 * Deterministically hash an IP address with HMAC-SHA256 for privacy-preserving
 * unique-listener and session grouping. Returns null for falsy inputs.
 */
function anonymizeIp(ip, secret = process.env.IP_HASH_SECRET) {
  if (!ip) return null;
  if (!secret) {
    throw new Error('IP_HASH_SECRET environment variable is required');
  }
  return crypto
    .createHmac('sha256', secret)
    .update(String(ip))
    .digest('base64url')
    .slice(0, 22);
}

module.exports = { anonymizeIp };
