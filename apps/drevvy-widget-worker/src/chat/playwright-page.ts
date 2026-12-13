import type { Frame, Page, Route, WebSocketRoute } from 'playwright';

import { detectLeadForms, LEAD_OPENER_PATTERNS } from '../forms/detect';
import {
  MAX_REDIRECTS,
  MAX_RESPONSE_BYTES,
  assertNetworkTarget,
  assertPublicResolution,
  assertPublicUrl,
  defaultLookup,
  outboundUrlAllowed,
  type HostLookup,
} from '../net/ssrf';
import { isPrivateFieldHint, type OutreachFill } from '../forms/outreach';
import type { FrameSnapshot } from '../widgets/evidence';
import { asksForShopperContact, hasCaptchaChallenge, isContactField, isForbiddenContactSelector } from '../widgets/guards';
import { isDestroyedContext, withNavigationRetry } from '../widgets/navigation';
import { isOverlayDismiss } from '../widgets/overlays';
import { WIDGET_ADAPTERS, type WidgetVendor } from '../widgets/vendors';
import type { ChatPage } from './types';

const CAPTCHA_FRAME = /google\.com\/recaptcha\/api2|hcaptcha\.com\/captcha|challenges\.cloudflare\.com\/turnstile/i;
const VISIBLE_CHALLENGE = [
  'iframe[src*="recaptcha/api2"]',
  'iframe[src*="recaptcha/enterprise"]',
  'iframe[src*="hcaptcha.com/captcha"]',
  'iframe[src*="challenges.cloudflare.com/turnstile"]',
  '.g-recaptcha',
  '.h-captcha',
  '.cf-turnstile',
  '#rc-imageselect',
].join(', ');

function outreachSelectors(fill: OutreachFill): string[] {
  const selectors: string[] = [];
  if (fill.id && /^[\w.-]+$/.test(fill.id)) selectors.push(`[id="${fill.id}"]`);
  if (fill.name && /^[A-Za-z][\w:-]*$/.test(fill.name)) selectors.push(`[name="${fill.name}"]`);
  return selectors;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const BROWSER_FETCH_TIMEOUT_MS = 15_000;
const PASSTHROUGH_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export type GuardedBrowserRoute = {
  request(): {
    url(): string;
    resourceType(): string;
    headers(): Record<string, string>;
  };
  fetch(options: {
    url?: string;
    maxRedirects?: number;
    timeout?: number;
    headers?: Record<string, string>;
  }): Promise<{
    status(): number;
    headers(): Record<string, string>;
    body(): Promise<Buffer>;
  }>;
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
  fulfill(options: {
    status?: number;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }): Promise<void>;
};

/**
 * Follow browser redirects here. Playwright 1.49 does not call page.route for
 * a hop Chromium starts from a fulfilled 3xx, so only the final response is fulfilled.
 */
export async function guardPlaywrightRoute(
  route: GuardedBrowserRoute,
  lookup: HostLookup = defaultLookup,
): Promise<void> {
  try {
    const request = route.request();
    const initial = request.url();
    let initialUrl: URL;
    try {
      initialUrl = new URL(initial);
    } catch {
      await route.abort('blockedbyclient');
      return;
    }
    if (PASSTHROUGH_PROTOCOLS.has(initialUrl.protocol)) {
      await route.continue();
      return;
    }
    if (request.resourceType() === 'websocket') {
      if (!(await outboundUrlAllowed(initial, lookup))) {
        await route.abort('blockedbyclient');
        return;
      }
      await route.continue();
      return;
    }

    let current = initial;
    for (let followed = 0; followed <= MAX_REDIRECTS; followed += 1) {
      const target = await assertPublicUrl(current, lookup);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        await route.abort('blockedbyclient');
        return;
      }
      const response = await route.fetch({
        url: current,
        maxRedirects: 0,
        timeout: BROWSER_FETCH_TIMEOUT_MS,
        ...headersForHop(request.headers(), initialUrl, target),
      });
      if (!isRedirectStatus(response.status())) {
        await fulfillFinal(route, response);
        return;
      }
      if (followed === MAX_REDIRECTS) {
        await route.abort('blockedbyclient');
        return;
      }
      const location = headerLookup(response.headers(), 'location');
      if (!location || /[\r\n]/.test(location)) {
        await route.abort('blockedbyclient');
        return;
      }
      try {
        current = new URL(location, current).toString();
      } catch {
        await route.abort('blockedbyclient');
        return;
      }
    }
  } catch {
    await route.abort('blockedbyclient').catch(() => undefined);
  }
}

function headersForHop(
  original: Record<string, string>,
  from: URL,
  to: URL,
): { headers: Record<string, string> } | Record<string, never> {
  if (from.host === to.host) return {};
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(original)) {
    const key = name.toLowerCase();
    if (key === 'host' || key === 'cookie' || key === 'authorization' || key === 'proxy-authorization') continue;
    headers[name] = value;
  }
  return { headers };
}

async function fulfillFinal(
  route: GuardedBrowserRoute,
  response: {
    status(): number;
    headers(): Record<string, string>;
    body(): Promise<Buffer>;
  },
): Promise<void> {
  if (isRedirectStatus(response.status())) {
    await route.abort('blockedbyclient');
    return;
  }
  const body = await response.body();
  const headers = response.headers();
  if (responseTooLarge(headers, body)) {
    await route.abort('blockedbyclient');
    return;
  }
  await route.fulfill({
    status: response.status(),
    headers: browserResponseHeaders(headers, body.byteLength),
    body,
  });
}

function responseTooLarge(headers: Record<string, string>, body: Buffer): boolean {
  const advertised = headerLookup(headers, 'content-length');
  if (advertised !== undefined && (!/^\d+$/.test(advertised.trim()) || Number(advertised) > MAX_RESPONSE_BYTES)) {
    return true;
  }
  return body.byteLength > MAX_RESPONSE_BYTES;
}

function browserResponseHeaders(headers: Record<string, string>, bodyLength: number): Record<string, string> {
  const listed = new Set(
    (headerLookup(headers, 'connection') ?? '')
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.length > 0 && part !== 'close'),
  );
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || listed.has(key) || key === 'content-encoding' || key === 'content-length') {
      continue;
    }
    safe[name] = value;
  }
  safe['content-length'] = String(bodyLength);
  return safe;
}

function headerLookup(headers: Record<string, string>, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(headers, name)) {
    const value = headers[name]?.trim();
    return value ? value : undefined;
  }
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  const value = found?.[1]?.trim();
  return value ? value : undefined;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export async function launchChatBrowser(settleMs = 3_000): Promise<{ chatPage: ChatPage; close: () => Promise<void> }> {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (compatible; DrevvyWidgetChat/0.1; +https://drevvy.com)',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  return {
    chatPage: new PlaywrightChatPage(page, settleMs),
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}

export class PlaywrightChatPage implements ChatPage {
  private readonly network: string[] = [];
  private statusCode: number | null = null;
  private guardReady: Promise<void> | null = null;

  constructor(
    private readonly page: Page,
    private readonly settleMs: number,
  ) {
    this.page.on('request', (request) => {
      if (this.network.length < 500) this.network.push(request.url());
    });
  }

  async goto(url: string): Promise<void> {
    const target = assertNetworkTarget(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error('URL scheme is not allowed.');
    }
    await assertPublicResolution(target.hostname);
    await this.installRequestGuard();
    const response = await this.page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    this.statusCode = response?.status() ?? null;
  }

  private installRequestGuard(): Promise<void> {
    if (!this.guardReady) this.guardReady = this.installNetworkGuards();
    return this.guardReady;
  }

  /**
   * Playwright 1.49 does not call page.route for a redirect it follows itself.
   * guardPlaywrightRoute fetches every hop with redirects disabled and fulfills
   * only the final non-redirect response.
   */
  private async installNetworkGuards(): Promise<void> {
    await this.page.routeWebSocket(/.*/, (ws) => {
      void this.guardWebSocket(ws);
    });
    await this.page.route('**/*', (route) => this.guardRequest(route));
  }

  private async guardRequest(route: Route): Promise<void> {
    await guardPlaywrightRoute(route);
  }

  private async guardWebSocket(ws: WebSocketRoute): Promise<void> {
    try {
      if (await outboundUrlAllowed(ws.url())) {
        ws.connectToServer();
        return;
      }
    } catch {
      // A lookup failure is treated as a blocked socket.
    }
    await ws.close({ code: 1008, reason: 'blocked' }).catch(() => undefined);
  }

  httpStatus(): number | null {
    return this.statusCode;
  }

  async content(): Promise<string> {
    return this.page.content();
  }

  async widgetHtml(vendor: WidgetVendor | null): Promise<string> {
    if (!vendor) return '';
    const adapter = WIDGET_ADAPTERS[vendor];
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame()) continue;
      if (!adapter.frameUrl.test(frame.url())) continue;
      try {
        return await frame.content();
      } catch {
        continue;
      }
    }
    for (const selector of adapter.containerSelectors) {
      if (isForbiddenContactSelector(selector)) continue;
      const loc = this.page.locator(selector).first();
      try {
        if ((await loc.count()) === 0) continue;
        return (await loc.innerHTML()) ?? '';
      } catch {
        continue;
      }
    }
    return '';
  }

  async readLatestDealerText(selectors: string[]): Promise<string | null> {
    const deadline = Date.now() + 8_000;
    let text = await this.readOnce(selectors);
    while (!text && Date.now() < deadline) {
      await delay(400);
      text = await this.readOnce(selectors);
    }
    return text;
  }

  private async readOnce(selectors: string[]): Promise<string | null> {
    for (const frame of this.page.frames()) {
      for (const selector of selectors) {
        if (isForbiddenContactSelector(selector)) continue;
        try {
          const loc = frame.locator(selector);
          const count = await loc.count();
          if (count === 0) continue;
          const text = (await loc.nth(count - 1).innerText()).trim();
          if (text) return text;
        } catch {
          continue;
        }
      }
    }
    return null;
  }

  async screenshot(): Promise<Buffer> {
    const bytes = await this.page.screenshot({ type: 'png', fullPage: false });
    return Buffer.from(bytes);
  }

  async click(selectors: string[]): Promise<boolean> {
    return this.withSelector(selectors, async (frame, selector) => {
      const loc = frame.locator(selector).first();
      if ((await loc.count()) === 0) return false;
      await loc.click({ timeout: 2_000 });
      return true;
    });
  }

  async fill(selectors: string[], value: string): Promise<boolean> {
    return this.withSelector(selectors, async (frame, selector) => {
      const loc = frame.locator(selector).first();
      if ((await loc.count()) === 0) return false;
      const attrs = {
        type: await loc.getAttribute('type'),
        name: await loc.getAttribute('name'),
        id: await loc.getAttribute('id'),
        placeholder: await loc.getAttribute('placeholder'),
        ariaLabel: await loc.getAttribute('aria-label'),
      };
      if (isContactField(attrs)) return false;
      await loc.fill(value, { timeout: 2_000 });
      return true;
    });
  }

  async pressEnter(selectors: string[]): Promise<boolean> {
    return this.withSelector(selectors, async (frame, selector) => {
      const loc = frame.locator(selector).first();
      if ((await loc.count()) === 0) return false;
      const attrs = {
        type: await loc.getAttribute('type'),
        name: await loc.getAttribute('name'),
        id: await loc.getAttribute('id'),
        placeholder: await loc.getAttribute('placeholder'),
        ariaLabel: await loc.getAttribute('aria-label'),
      };
      if (isContactField(attrs)) return false;
      await loc.press('Enter', { timeout: 2_000 });
      return true;
    });
  }

  async captchaVisible(vendor: WidgetVendor | null): Promise<boolean> {
    const html = await this.widgetHtml(vendor);
    if (hasCaptchaChallenge(html)) return true;
    if (vendor && this.captchaInsideVendorFrame(vendor)) return true;
    return this.visibleChallengeInViewport();
  }

  private captchaInsideVendorFrame(vendor: WidgetVendor): boolean {
    const adapter = WIDGET_ADAPTERS[vendor];
    return this.page.frames().some((frame) => {
      if (!CAPTCHA_FRAME.test(frame.url()) || /size=invisible/i.test(frame.url())) return false;
      let parent = frame.parentFrame();
      while (parent) {
        if (adapter.frameUrl.test(parent.url())) return true;
        parent = parent.parentFrame();
      }
      return false;
    });
  }

  private visibleChallengeInViewport(): Promise<boolean> {
    return withNavigationRetry(() => this.findVisibleChallenge(), () => this.waitForReload());
  }

  private async findVisibleChallenge(): Promise<boolean> {
    const locator = this.page.locator(VISIBLE_CHALLENGE);
    const count = Math.min(await this.locatorCount(locator), 20);
    const viewport = this.page.viewportSize() ?? { width: 1280, height: 720 };
    for (let index = 0; index < count; index += 1) {
      const item = locator.nth(index);
      try {
        const src = (await item.getAttribute('src')) ?? '';
        const size = (await item.getAttribute('data-size')) ?? '';
        if (/size=invisible/i.test(src) || size === 'invisible') continue;
        const badge = await item.evaluate((element) => Boolean(element.closest('.grecaptcha-badge')));
        if (badge) continue;
        const box = await item.boundingBox();
        if (!box || box.width < 8 || box.height < 8) continue;
        const inView = box.x < viewport.width && box.y < viewport.height && box.x + box.width > 0 && box.y + box.height > 0;
        if (inView) return true;
      } catch (error) {
        if (isDestroyedContext(error)) throw error;
      }
    }
    return false;
  }

  async contactFormVisible(vendor: WidgetVendor | null): Promise<boolean> {
    return asksForShopperContact(await this.widgetHtml(vendor));
  }

  async shadowHtml(): Promise<string> {
    const chunks: string[] = [];
    for (const frame of this.page.frames()) {
      try {
        const html = await frame.evaluate(() => {
          type NodeLike = {
            shadowRoot?: NodeLike | null;
            outerHTML?: string;
            querySelectorAll: (selector: string) => ArrayLike<NodeLike>;
          };
          const found: string[] = [];
          const visit = (root: NodeLike) => {
            const nodes = root.querySelectorAll('*');
            for (let index = 0; index < nodes.length; index += 1) {
              const shadow = nodes[index]?.shadowRoot;
              if (!shadow) continue;
              const forms = shadow.querySelectorAll('form');
              for (let formIndex = 0; formIndex < forms.length; formIndex += 1) {
                const markup = forms[formIndex]?.outerHTML;
                if (markup) found.push(markup);
              }
              visit(shadow);
            }
          };
          const doc = (globalThis as { document?: NodeLike }).document;
          if (doc) visit(doc);
          return found.join('\n');
        });
        if (html) chunks.push(html);
      } catch {
        continue;
      }
    }
    return chunks.join('\n');
  }

  async clickLeadOpener(): Promise<boolean> {
    const marker = 'data-drevvy-lead-opener';
    let best: { rank: number; y: number; frame: Frame } | null = null;
    for (const frame of this.page.frames()) {
      let found: { rank: number; y: number };
      try {
        found = await frame.evaluate(({ patterns, markerName }) => {
          type Candidate = {
            closest: (selector: string) => unknown;
            innerText?: string;
            getAttribute: (name: string) => string | null;
            setAttribute: (name: string, value: string) => void;
            removeAttribute: (name: string) => void;
            getBoundingClientRect: () => { width: number; height: number; y: number };
          };
          const docs = (globalThis as { document?: { querySelectorAll: (selector: string) => ArrayLike<Candidate> } }).document;
          const nodes = docs ? docs.querySelectorAll('a, button, [role="button"]') : [];
          const ranks = patterns.map((source) => new RegExp(source, 'i'));
          let choice: { element: Candidate; rank: number; y: number } | null = null;
          for (let index = 0; index < nodes.length; index += 1) {
            const element = nodes[index];
            if (!element || element.closest('form')) continue;
            element.removeAttribute(markerName);
            const text = (element.innerText || element.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 40) continue;
            const rank = ranks.findIndex((pattern) => pattern.test(text));
            if (rank < 0) continue;
            const box = element.getBoundingClientRect();
            if (box.width < 8 || box.height < 8) continue;
            if (!choice || rank < choice.rank || (rank === choice.rank && box.y < choice.y)) {
              choice = { element, rank, y: box.y };
            }
          }
          if (!choice) return { rank: 99, y: 0 };
          choice.element.setAttribute(markerName, '1');
          return { rank: choice.rank, y: choice.y };
        }, { patterns: [...LEAD_OPENER_PATTERNS], markerName: marker });
      } catch {
        continue;
      }
      if (found.rank > 90) continue;
      if (!best || found.rank < best.rank || (found.rank === best.rank && found.y < best.y)) {
        best = { rank: found.rank, y: found.y, frame };
      }
    }
    if (!best) return false;
    const marked = best.frame.locator(`[${marker}="1"]`).first();
    try {
      if ((await marked.count()) > 0) await marked.click({ timeout: 3_000 });
    } catch {
      try {
        await best.frame.evaluate((markerName) => {
          const docs = (globalThis as { document?: { querySelector: (selector: string) => { dispatchEvent: (event: Event) => boolean } | null } }).document;
          const clickEvent = (globalThis as { MouseEvent?: new (type: string, init: { bubbles: boolean; cancelable: boolean }) => Event }).MouseEvent;
          const target = docs?.querySelector(`[${markerName}="1"]`);
          if (clickEvent && target) target.dispatchEvent(new clickEvent('click', { bubbles: true, cancelable: true }));
        }, marker);
      } catch {
        return false;
      }
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        const html = await this.page.content();
        const shadow = await this.shadowHtml();
        const frames = await this.frames();
        if (detectLeadForms([html, shadow, ...frames.map((frame) => frame.html)].join('\n')).length > 0) return true;
      } catch {
        // The click can replace the document. The next read retries.
      }
      await delay(200);
    }
    return true;
  }

  async settle(): Promise<void> {
    try {
      await this.page.waitForLoadState('networkidle', { timeout: 8_000 });
    } catch {
      // Chat widgets often keep a request open. The extra wait below still runs.
    }
    await delay(this.settleMs);
    await this.page.mouse.move(24, 24);
    await this.page.mouse.move(280, 180);
    await this.page.mouse.wheel(0, 480);
    await this.page.mouse.wheel(0, -240);
  }

  networkUrls(): string[] {
    return [...this.network];
  }

  async frames(): Promise<FrameSnapshot[]> {
    const found: FrameSnapshot[] = [];
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame()) continue;
      try {
        found.push({ url: frame.url(), html: await frame.content() });
      } catch {
        continue;
      }
    }
    return found;
  }

  async dismissOverlays(): Promise<string[]> {
    const dismissed: string[] = [];
    const frames = this.page.frames().filter((frame) => !/gubagoo|carnow|podium|impel|truvideo|smartpath/i.test(frame.url()));
    for (const frame of frames) {
      const buttons = frame.locator('button, [role="button"], input[type="button"]');
      const count = Math.min(await this.locatorCount(buttons), 30);
      for (let index = 0; index < count; index += 1) {
        const button = buttons.nth(index);
        try {
          const label = ((await button.innerText()) || (await button.getAttribute('value')) || (await button.getAttribute('aria-label')) || '').trim();
          const context = await button.evaluate((element) => {
            const box = element.closest('div, section, form, aside');
            return (box?.textContent ?? '').slice(0, 400);
          });
          if (!isOverlayDismiss(label, context)) continue;
          await button.click({ timeout: 1_000 });
          dismissed.push(label);
        } catch {
          continue;
        }
      }
    }
    return dismissed;
  }

  async launcherVisible(selectors: string[], frameUrl: RegExp | null): Promise<boolean> {
    if (await this.selectorExists(selectors)) return true;
    if (!frameUrl) return false;
    for (const frame of this.page.frames()) {
      if (!frameUrl.test(frame.url())) continue;
      try {
        if ((await frame.locator('button, [role="button"]').count()) > 0) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async composerVisible(selectors: string[], frameUrl: RegExp | null): Promise<boolean> {
    if (await this.selectorExists(selectors)) return true;
    if (!frameUrl) return false;
    for (const frame of this.page.frames()) {
      if (!frameUrl.test(frame.url())) continue;
      try {
        if ((await frame.locator('textarea, [contenteditable="true"]').count()) > 0) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  async clickOpener(selectors: string[], text: RegExp): Promise<boolean> {
    if (await this.click(selectors)) return true;
    return this.clickMatchingText(text);
  }

  async unreadableFrame(urlPattern: RegExp): Promise<boolean> {
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || !urlPattern.test(frame.url())) continue;
      try {
        const html = await frame.content();
        if (!html.trim()) return true;
      } catch {
        return true;
      }
    }
    const locator = this.page.locator('iframe');
    const count = Math.min(await locator.count().catch(() => 0), 20);
    for (let index = 0; index < count; index += 1) {
      const src = (await locator.nth(index).getAttribute('src').catch(() => null)) ?? '';
      if (!urlPattern.test(src)) continue;
      const readable = this.page.frames().some((frame) => frame !== this.page.mainFrame() && urlPattern.test(frame.url()));
      if (!readable) return true;
    }
    return false;
  }

  private async clickMatchingText(pattern: RegExp): Promise<boolean> {
    for (const frame of this.page.frames()) {
      const buttons = frame.locator('button, a, [role="button"], input[type="button"], input[type="submit"]');
      const count = Math.min(await buttons.count().catch(() => 0), 40);
      for (let index = 0; index < count; index += 1) {
        const button = buttons.nth(index);
        try {
          const label = ((await button.innerText()) || (await button.getAttribute('value')) || (await button.getAttribute('aria-label')) || '').trim();
          if (!pattern.test(label)) continue;
          await button.click({ timeout: 2_000 });
          return true;
        } catch {
          continue;
        }
      }
    }
    return false;
  }

  async clickPoint(x: number, y: number): Promise<boolean> {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 4000 || y > 4000) return false;
    await this.page.mouse.click(x, y);
    return true;
  }

  async fillOutreach(fill: OutreachFill): Promise<boolean> {
    if (isPrivateFieldHint(`${fill.name ?? ''} ${fill.id ?? ''}`)) return false;
    const selectors = outreachSelectors(fill);
    if (selectors.length === 0) return false;
    for (const selector of selectors) {
      for (const frame of this.page.frames()) {
        try {
          const loc = frame.locator(selector).first();
          if ((await loc.count()) === 0) continue;
          const blob = [
            await loc.getAttribute('name'),
            await loc.getAttribute('id'),
            await loc.getAttribute('placeholder'),
            await loc.getAttribute('aria-label'),
          ]
            .filter((part): part is string => Boolean(part))
            .join(' ');
          if (isPrivateFieldHint(blob)) return false;
          await loc.fill(fill.value, { timeout: 2_000 });
          return true;
        } catch {
          continue;
        }
      }
    }
    return false;
  }

  async submitForm(formId: string | null, buttonText: string | null): Promise<boolean> {
    const formSelector = formId && /^[\w.-]+$/.test(formId) ? `form[id="${formId}"]` : 'form';
    for (const frame of this.page.frames()) {
      try {
        const form = frame.locator(formSelector).first();
        if ((await form.count()) === 0) continue;
        if (buttonText) {
          const named = form.getByRole('button', { name: buttonText, exact: true }).first();
          if ((await named.count()) > 0) {
            await named.click({ timeout: 2_000 });
            return true;
          }
        }
        const submit = form.locator('button[type="submit"], input[type="submit"], button').first();
        if ((await submit.count()) === 0) continue;
        await submit.click({ timeout: 2_000 });
        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async locatorCount(locator: { count: () => Promise<number> }): Promise<number> {
    return withNavigationRetry(
      () => locator.count(),
      () => this.waitForReload(),
    );
  }

  private async waitForReload(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => undefined);
  }

  private async selectorExists(selectors: string[]): Promise<boolean> {
    return this.withSelector(selectors, async (frame, selector) => (await frame.locator(selector).count()) > 0);
  }

  private async withSelector(
    selectors: string[],
    visit: (frame: Frame, selector: string) => Promise<boolean>,
  ): Promise<boolean> {
    for (const selector of selectors) {
      if (isForbiddenContactSelector(selector)) continue;
      for (const frame of this.page.frames()) {
        try {
          if (await visit(frame, selector)) return true;
        } catch (error) {
          if (!isDestroyedContext(error)) continue;
          try {
            await this.waitForReload();
            if (await visit(frame, selector)) return true;
          } catch (retryError) {
            if (isDestroyedContext(retryError)) throw retryError;
          }
        }
      }
    }
    return false;
  }
}
