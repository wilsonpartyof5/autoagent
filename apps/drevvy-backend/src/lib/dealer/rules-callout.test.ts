import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEALER_RULES_BULLETS,
  DEALER_RULES_LINE,
  DEALER_RULES_TITLE,
} from './rules-callout';

const HERE = dirname(fileURLToPath(import.meta.url));

const APPROVED_LINE =
  'In-app chat only · Shopper contact stays private · Share an itemized out-the-door price';

const APPROVED_BULLETS = [
  "All messages stay in this dashboard. Shoppers never share a phone number, email or address, so please don't ask for them.",
  "You'll see the shopper's first name and, if it helps with financing, their ZIP.",
  'Shoppers want your best itemized out-the-door price: vehicle price, doc fee, taxes, title/registration and any add-ons, each listed with a total.',
  "Shopper quick replies are the shopper's own requests. Drevvy doesn't negotiate for them.",
  'If a dealer keeps withholding an itemized out-the-door price, they get warnings and may be reviewed for removal from the Drevvy network.',
];

test('the dealer rules callout uses the approved line, title, and bullets', () => {
  assert.equal(DEALER_RULES_LINE, APPROVED_LINE);
  assert.equal(DEALER_RULES_TITLE, 'How Drevvy chat works');
  assert.deepEqual([...DEALER_RULES_BULLETS], APPROVED_BULLETS);
  assert.equal(DEALER_RULES_LINE.includes('\n'), false);
});

test('the conversation callout renders that copy from an info button and drops the old paragraph', () => {
  const pane = readFileSync(join(HERE, '../../components/dealer/conversation-pane.tsx'), 'utf8');
  const callout = readFileSync(join(HERE, '../../components/dealer/rules-callout.tsx'), 'utf8');
  const css = readFileSync(join(HERE, '../../app/glass.css'), 'utf8');
  assert.match(pane, /<RulesCallout/);
  assert.equal(pane.includes('Message-only. Shopper first name is shown'), false);
  assert.equal(pane.includes('This desk does not text'), false);
  assert.match(callout, /\{DEALER_RULES_LINE\}/);
  assert.match(callout, /\{DEALER_RULES_TITLE\}/);
  assert.match(callout, /DEALER_RULES_BULLETS\.map/);
  assert.match(callout, /aria-label=\{DEALER_RULES_TITLE\}/);
  assert.match(callout, /event\.key !== 'Escape'/);
  assert.match(callout, /className="note rules-callout"/);
  assert.match(callout, /className="rules-info"/);
  assert.match(css, /\.glass-app \.rules-pop \{[\s\S]*?max-width:\s*100%/);
});
