import { ConfigError } from './options.js';

// Rakazo's loopback reader for a wake sender proof (#611). It is the one
// implementation of "which bot is this token": the API holds the decryption
// key, so wake-api asks it rather than growing a second secret store.
export const DEFAULT_SENDER_VERIFY_URL =
  'http://127.0.0.1:3100/internal/wake-sender';

const VERIFY_TIMEOUT_MS = 3000;

export type SenderClaim = {
  botId: string;
  token: string;
};

// The verified bot id, or null when Rakazo refused the proof. A verifier that
// cannot be reached throws SenderVerifyUnavailable, so a route can answer 503
// instead of reporting a refusal it never got.
export type SenderVerifier = (claim: SenderClaim) => Promise<string | null>;

export class SenderVerifyUnavailable extends Error {}

export function parseSenderVerifyUrl(value: string | undefined): string {
  const raw = value?.trim();
  if (raw === undefined || raw === '') {
    return DEFAULT_SENDER_VERIFY_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(
      `WAKE_SENDER_VERIFY_URL is not a URL: ${JSON.stringify(raw)}`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      'WAKE_SENDER_VERIFY_URL must start with http:// or https://',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigError(
      'WAKE_SENDER_VERIFY_URL must not carry a query or fragment',
    );
  }
  return raw.replace(/\/+$/, '');
}

// The route answers a bot id or nothing, never the token and never the value it
// expected, so a refusal teaches the caller nothing it did not already hold.
export function httpSenderVerifier(url: string): SenderVerifier {
  return async ({ botId, token }) => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'wake-api',
        },
        body: JSON.stringify({ botId, token }),
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      });
    } catch {
      throw new SenderVerifyUnavailable('sender verification unreachable');
    }
    if (response.status === 200) {
      const body: unknown = await response.json().catch(() => null);
      if (
        body !== null &&
        typeof body === 'object' &&
        'botId' in body &&
        body.botId === botId
      ) {
        return botId;
      }
      return null;
    }
    // 401 is a refused proof. 400 and 404 mean Rakazo would not take the
    // request at all (a malformed claim, or a call that did not arrive over
    // loopback), which is still a refusal as far as the caller is concerned.
    if (
      response.status === 400 ||
      response.status === 401 ||
      response.status === 404
    ) {
      return null;
    }
    throw new SenderVerifyUnavailable(
      `sender verification answered ${response.status}`,
    );
  };
}
