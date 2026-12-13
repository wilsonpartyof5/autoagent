/**
 * Authenticated responses must not be stored by a shared cache.
 * `private` keeps a browser from reusing another shopper's or dealer's payload.
 */

export const PRIVATE_NO_STORE = 'private, no-store';

export function privateNoStore<T extends Response>(response: T): T {
  response.headers.set('Cache-Control', PRIVATE_NO_STORE);
  return response;
}
