import type { Metadata } from 'next';
import Link from 'next/link';
import { StoreBadge } from '@/components/landing/store-badges';
import { storeUrlsFromEnv } from '@/lib/store-links';
import styles from './home-v3.module.css';

const DEALER_MAIL = 'mailto:sales@drevvy.com?subject=Dealer%20partnership%20inquiry';
const CONTACT_MAIL = 'mailto:support@drevvy.com';

const copy = {
  forShoppers: 'For shoppers',
  forDealers: 'For dealers',
  talkToDrevvy: 'Talk to Drevvy',
  shopperTitleA: 'A clearer way',
  shopperTitleB: 'to shop for a car.',
  shopperLede:
    'Compare a car’s asking price with similar listings, ask the dealer questions privately, and decide what’s worth pursuing. You choose when to share your contact details.',
  seeHow: 'See how it works',
  oneKey: 'ONE KEY · ILLUSTRATIVE EXAMPLE',
  marketplace: 'Marketplace Intelligence',
  rav4: '2025 Toyota RAV4 XLE',
  asking: 'Asking price',
  askingValue: '$31,400',
  comparable: 'Comparable asking prices',
  comparableValue: '$29,800–$31,100',
  compared: 'Compared with similar listings',
  above: 'Above range',
  whatYouCanDo: 'What you can do with it',
  whatYouCanDoBody: 'Ask what explains the higher price or shortlist a similar car for less.',
  shopPace: 'Shop at your own pace',
  browse: 'Browse for free',
  browseBody: 'Search real listings nationwide and find cars worth a closer look.',
  unlock: 'Unlock Marketplace Intelligence',
  unlockBody:
    'Spend one Key to compare a car’s asking price with similar listings. Spot a price worth a closer look, compare your shortlist, and know what to ask the dealer. Revisit the insight for that car without spending another Key.',
  askPrivately: 'Ask the dealer privately',
  askPrivatelyBody: 'Use another Key to open a private conversation with a salesperson and ask what matters to you.',
  transparency: 'What transparency looks like',
  transparencyLede: 'When you’re ready to talk numbers, ask for a written breakdown. Here’s an example.',
  exampleQuote: 'See an example out-the-door quote',
  vehiclePrice: 'Vehicle price',
  docFee: 'Dealer documentation fee',
  docFeeValue: '$499',
  addOns: 'Required add-ons',
  addOnsValue: '$0',
  taxes: 'Taxes, title & registration',
  taxesValue: '$1,761',
  total: 'Total',
  totalValue: '$33,660',
  whenContact: 'When does a dealer get my contact details?',
  whenContactBody: 'You choose when to share your phone number or email.',
  howKeys: 'How do I buy Keys?',
  howKeysBody: 'Buy a one-time Key pack in the app and use the Keys as you shop.',
  forDealerships: 'For dealerships',
  dealerTitleA: 'Meet shoppers who picked',
  dealerTitleB: 'your vehicle.',
  dealerLede:
    'Drevvy brings you a private inquiry about a specific car in your inventory. Your team controls the price and terms. Give the shopper a clear quote so they can decide whether to move forward.',
  illustrativeInquiry: 'ILLUSTRATIVE DEALER INQUIRY',
  quoteRequest: 'Quote request',
  vehicle: 'Vehicle',
  stock: 'Stock number',
  stockValue: 'RAV-2148',
  shopperRequest: 'Shopper request',
  shopperRequestValue: 'Itemized out-the-door price',
  contactLabel: 'Contact',
  contactValue: 'Private conversation',
  salesTeam: 'What your sales team gets',
  reason: 'Shoppers with a reason to reach out',
  reasonBody:
    'Shoppers buy Keys in the app and spend one to open a private conversation about a specific car on your lot. That small paid commitment gives your team a signal of interest before you reply.',
  fewer: 'Fewer repeat pricing questions',
  fewerBody: 'One written breakdown covers the vehicle price, fees, add-ons and estimated taxes up front.',
  control: 'Control of your quote',
  controlBody:
    'Your team sets pricing, labels required and optional add-ons, and handles next steps with shoppers who choose to move forward.',
  feesTitle: 'Dealer fees tied to accepted deals',
  feesBody:
    'Under our proposed performance-based model, your dealership pays a fee when a shopper accepts your deal through Drevvy. Browsing, starting a conversation, and requesting or receiving a quote carry no dealer fee under this model.',
  feesTerms: 'Your team sets the price and terms of every quote.',
  howDealers: 'How participating dealers use Drevvy',
  connect: 'Connect inventory',
  connectBody: 'Work with Drevvy to onboard your dealership and sync your listings.',
  reply: 'Reply to the shopper',
  replyBody: 'Use the dealer dashboard to answer questions and share an itemized quote in a private conversation.',
  nextSteps: 'Agree on next steps',
  nextStepsBody: 'If the shopper wants to proceed, coordinate a visit or follow-up when they’re ready.',
  askOnboarding: 'Ask about dealer onboarding',
  outreach: 'Current dealer outreach and opt-out information',
  illustrativeFooter: 'Website concept · Illustrative product examples',
  contactDrevvy: 'Contact Drevvy',
} as const;

type Audience = 'shoppers' | 'dealers';

function audienceOf(value: string | string[] | undefined): Audience {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === 'dealers' ? 'dealers' : 'shoppers';
}

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}): Promise<Metadata> {
  const params = await searchParams;
  const dealers = audienceOf(params.view) === 'dealers';
  const title = dealers ? `${copy.dealerTitleA} ${copy.dealerTitleB}` : `${copy.shopperTitleA} ${copy.shopperTitleB}`;
  const description = dealers ? copy.dealerLede : copy.shopperLede;
  const url = dealers ? 'https://www.drevvy.com/?view=dealers' : 'https://www.drevvy.com';

  return {
    title,
    description,
    openGraph: {
      title,
      description,
      type: 'website',
      url,
      siteName: 'Drevvy',
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
    },
    alternates: {
      canonical: url,
    },
  };
}

function Logo({ label }: { label?: string }) {
  return (
    <Link href="/" className={styles.logo} aria-label={label}>
      <img src="/logo.svg" alt={label ? '' : 'Drevvy'} width={95} height={28} />
    </Link>
  );
}

function StoreBadges({ placement }: { placement: 'nav' | 'hero' }) {
  const urls = storeUrlsFromEnv();
  return (
    <div className={placement === 'nav' ? styles.navBadges : styles.heroBadges}>
      <StoreBadge store="ios" href={urls.appStore} />
      <StoreBadge store="android" href={urls.playStore} />
    </div>
  );
}

function PriceRow({ label, value, total = false }: { label: string; value: string; total?: boolean }) {
  return (
    <div className={total ? `${styles.row} ${styles.total}` : styles.row}>
      <span>{label}</span>
      {total ? <span>{value}</span> : <b>{value}</b>}
    </div>
  );
}

function ShoppersView() {
  return (
    <>
      <section className={styles.hero} id="shop" aria-label={copy.forShoppers}>
        <div className={styles.heroGrid}>
          <div>
            <h1>
              {copy.shopperTitleA} <em>{copy.shopperTitleB}</em>
            </h1>
            <p>{copy.shopperLede}</p>
            <div className={styles.heroCta}>
              <StoreBadges placement="hero" />
              <a className={styles.linkQuiet} href="#how">
                {copy.seeHow}
              </a>
            </div>
          </div>
          <div className={styles.panel}>
            <small>{copy.oneKey}</small>
            <h2>{copy.marketplace}</h2>
            <p>{copy.rav4}</p>
            <PriceRow label={copy.asking} value={copy.askingValue} />
            <PriceRow label={copy.comparable} value={copy.comparableValue} />
            <PriceRow label={copy.compared} value={copy.above} />
            <p className={styles.insight}>
              <strong>{copy.whatYouCanDo}</strong>
              {copy.whatYouCanDoBody}
            </p>
          </div>
        </div>
      </section>

      <section className={`${styles.wrap} ${styles.sectionWrap}`} id="how">
        <h2>{copy.shopPace}</h2>
        <div className={styles.grid}>
          <div className={styles.card}>
            <h3>{copy.browse}</h3>
            <p>{copy.browseBody}</p>
          </div>
          <div className={styles.card}>
            <h3>{copy.unlock}</h3>
            <p>{copy.unlockBody}</p>
          </div>
          <div className={styles.card}>
            <h3>{copy.askPrivately}</h3>
            <p>{copy.askPrivatelyBody}</p>
          </div>
        </div>
      </section>

      <section className={styles.band}>
        <div className={styles.wrap}>
          <h2>{copy.transparency}</h2>
          <p>{copy.transparencyLede}</p>
          <details open>
            <summary>{copy.exampleQuote}</summary>
            <PriceRow label={copy.vehiclePrice} value={copy.askingValue} />
            <PriceRow label={copy.docFee} value={copy.docFeeValue} />
            <PriceRow label={copy.addOns} value={copy.addOnsValue} />
            <PriceRow label={copy.taxes} value={copy.taxesValue} />
            <PriceRow label={copy.total} value={copy.totalValue} total />
          </details>
          <details>
            <summary>{copy.whenContact}</summary>
            <p>{copy.whenContactBody}</p>
          </details>
          <details>
            <summary>{copy.howKeys}</summary>
            <p>{copy.howKeysBody}</p>
          </details>
        </div>
      </section>
    </>
  );
}

function DealersView() {
  return (
    <>
      <section className={styles.hero} aria-label={copy.forDealers}>
        <div className={styles.heroGrid}>
          <div>
            <div className={styles.eyebrow}>{copy.forDealerships}</div>
            <h1>
              {copy.dealerTitleA} <em>{copy.dealerTitleB}</em>
            </h1>
            <p>{copy.dealerLede}</p>
            <div className={styles.heroCta}>
              <a className={styles.btn} href={DEALER_MAIL}>
                {copy.talkToDrevvy}
              </a>
            </div>
          </div>
          <div className={styles.panel}>
            <small>{copy.illustrativeInquiry}</small>
            <h2>{copy.quoteRequest}</h2>
            <PriceRow label={copy.vehicle} value={copy.rav4} />
            <PriceRow label={copy.stock} value={copy.stockValue} />
            <PriceRow label={copy.shopperRequest} value={copy.shopperRequestValue} />
            <PriceRow label={copy.contactLabel} value={copy.contactValue} />
          </div>
        </div>
      </section>

      <section className={`${styles.wrap} ${styles.sectionWrap}`}>
        <h2>{copy.salesTeam}</h2>
        <div className={styles.grid}>
          <div className={styles.card}>
            <h3>{copy.reason}</h3>
            <p>{copy.reasonBody}</p>
          </div>
          <div className={styles.card}>
            <h3>{copy.fewer}</h3>
            <p>{copy.fewerBody}</p>
          </div>
          <div className={styles.card}>
            <h3>{copy.control}</h3>
            <p>{copy.controlBody}</p>
          </div>
        </div>
      </section>

      <section className={`${styles.wrap} ${styles.sectionWrap}`}>
        <div className={styles.card}>
          <h2>{copy.feesTitle}</h2>
          <p>{copy.feesBody}</p>
          <p>{copy.feesTerms}</p>
        </div>
      </section>

      <section className={styles.band}>
        <div className={styles.wrap}>
          <h2>{copy.howDealers}</h2>
          <div className={styles.grid}>
            <div className={styles.card}>
              <h3>{copy.connect}</h3>
              <p>{copy.connectBody}</p>
            </div>
            <div className={styles.card}>
              <h3>{copy.reply}</h3>
              <p>{copy.replyBody}</p>
            </div>
            <div className={styles.card}>
              <h3>{copy.nextSteps}</h3>
              <p>{copy.nextStepsBody}</p>
            </div>
          </div>
          <div className={styles.ctaRow}>
            <p>
              <a className={styles.btn} href={DEALER_MAIL}>
                {copy.askOnboarding}
              </a>
            </p>
            <Link href="/dealers">{copy.outreach}</Link>
          </div>
        </div>
      </section>
    </>
  );
}

export default async function LandingPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const params = await searchParams;
  const view = audienceOf(params.view);

  return (
    <div className={`${styles.root} home-v3`}>
      <style>{`html:has(.home-v3){overflow-x:clip}@media (prefers-reduced-motion: no-preference){html:has(.home-v3){scroll-behavior:smooth}}`}</style>
      <header className={styles.nav}>
        <div className={styles.navInner}>
          <Logo label="Drevvy home" />
          <nav className={styles.toggle} aria-label="For shoppers or For dealers">
            <Link href="/" aria-current={view === 'shoppers' ? 'page' : undefined}>
              {copy.forShoppers}
            </Link>
            <Link href="/?view=dealers" aria-current={view === 'dealers' ? 'page' : undefined}>
              {copy.forDealers}
            </Link>
          </nav>
          <div className={styles.navRight}>
            {view === 'shoppers' ? (
              <StoreBadges placement="nav" />
            ) : (
              <a className={styles.btn} href={DEALER_MAIL}>
                {copy.talkToDrevvy}
              </a>
            )}
          </div>
        </div>
      </header>

      <main>{view === 'shoppers' ? <ShoppersView /> : <DealersView />}</main>

      <footer className={styles.footer}>
        <div className={styles.footInner}>
          <Logo />
          <span className={styles.mock}>{copy.illustrativeFooter}</span>
          <div className={styles.footActions}>
            <nav className={styles.legal} aria-label="Legal">
              <Link href="/privacy">Privacy</Link>
              <Link href="/terms">Terms</Link>
              <Link href="/sms">SMS</Link>
            </nav>
            <a href={view === 'dealers' ? DEALER_MAIL : CONTACT_MAIL}>{copy.contactDrevvy}</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
