import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createDealerSignInDirectory,
  dealerSignInEligibility,
  literalIlike,
  type DealerProfileMatch,
} from './sign-in-eligibility';

const HERE = dirname(fileURLToPath(import.meta.url));

test('a membership or platform admin can receive a code, and a miss stays unknown', async () => {
  const directory = {
    async findByEmail(email: string): Promise<DealerProfileMatch[]> {
      if (email === 'gm@rockhill.example') {
        return [{ id: 'user-1', platformRole: null, hasMembership: true }];
      }
      if (email === 'admin@drevvy.example') {
        return [{ id: 'user-2', platformRole: 'platform_admin', hasMembership: false }];
      }
      if (email === 'shopper@rockhill.example') {
        return [{ id: 'user-3', platformRole: null, hasMembership: false }];
      }
      if (email === 'pending@rockhill.example') {
        return [{ id: 'user-4', platformRole: null, hasMembership: false, hasVerification: true }];
      }
      return [];
    },
  };
  assert.equal(await dealerSignInEligibility('gm@rockhill.example', directory), 'eligible');
  assert.equal(await dealerSignInEligibility('admin@drevvy.example', directory), 'eligible');
  assert.equal(await dealerSignInEligibility('shopper@rockhill.example', directory), 'unknown_dealership');
  assert.equal(await dealerSignInEligibility('pending@rockhill.example', directory), 'eligible');
  assert.equal(await dealerSignInEligibility('nobody@rockhill.example', directory), 'unknown_dealership');
});

test('a directory failure fails the lookup instead of claiming the email is unknown', async () => {
  const result = await dealerSignInEligibility('gm@rockhill.example', {
    findByEmail: async () => {
      throw new Error('db down');
    },
  });
  assert.equal(result, 'lookup_failed');
});

test('profile lookup treats mailbox wildcards as literal and reads membership', async () => {
  assert.equal(literalIlike('gm_desk@rockhill.example'), 'gm\\_desk@rockhill.example');
  const queries: string[] = [];
  const directory = createDealerSignInDirectory({
    from(table: string) {
      return {
        select() {
          return {
            ilike(_column: string, pattern: string) {
              queries.push(`${table}:${pattern}`);
              return {
                async limit() {
                  return {
                    data: [{ id: 'user-1', platform_role: null }],
                    error: null,
                  };
                },
              };
            },
            eq(column: string, value: string) {
              queries.push(`${table}:${column}:${value}`);
              return {
                async limit() {
                  return { data: [{ dealership_id: 'roof-1' }], error: null };
                },
              };
            },
          };
        },
      };
    },
  });
  const rows = await directory.findByEmail('gm_desk@rockhill.example');
  assert.equal(rows[0]?.hasMembership, true);
  assert.equal(queries[0], 'profiles:gm\\_desk@rockhill.example');
  assert.equal(queries[1], 'user_dealerships:user_id:user-1');
});

test('the sign-in route checks membership before it sends a code', () => {
  const route = readFileSync(join(HERE, '../../app/api/dealer/v1/auth/code/route.ts'), 'utf8');
  assert.match(route, /lookupSignInEligibility: lookupDealerSignInEligibility/);
});
