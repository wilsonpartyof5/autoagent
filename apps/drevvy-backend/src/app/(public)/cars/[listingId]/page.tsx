import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { Logo } from '@/components/landing/logo';
import { discoverClientIp } from '@/lib/public-discover/client-ip';
import {
  loadPublicShareListing,
  parseShareListingId,
  SHARE_GET_APP_LABEL,
  sharePageMetadata,
  type PublicShareView,
} from '@/lib/shopper/vdp-share';
import { GET_PATH } from '@/lib/store-links';

export const dynamic = 'force-dynamic';

type CarSharePageProps = {
  params: Promise<{ listingId: string }>;
};

async function listingIdFrom(params: CarSharePageProps['params']): Promise<string> {
  const { listingId } = await params;
  const parsed = parseShareListingId(listingId);
  if (!parsed) notFound();
  return parsed;
}

async function requestIp(): Promise<string> {
  try {
    return discoverClientIp(await headers());
  } catch {
    return 'unknown';
  }
}

export async function generateMetadata({ params }: CarSharePageProps): Promise<Metadata> {
  const listingId = await listingIdFrom(params);
  const view = await loadPublicShareListing(listingId, await requestIp());
  return sharePageMetadata(listingId, view);
}

function AppCta() {
  return (
    <Link
      href={GET_PATH}
      className="inline-flex min-h-12 w-full items-center justify-center rounded-2xl bg-[#4B3FD9] px-6 text-[17px] font-extrabold text-white outline-offset-2 hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#4B3FD9]"
    >
      {SHARE_GET_APP_LABEL}
    </Link>
  );
}

function ShareShell({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen flex-col bg-[radial-gradient(900px_600px_at_50%_-10%,#DCD8FF,transparent_70%),#EEF1F7] text-[#171A2C]">
      <header className="px-5 py-5 md:px-10">
        <Logo gradientId="logo-car-share" />
      </header>
      <div className="flex flex-1 items-start justify-center px-5 pb-16 md:items-center">
        <article className="w-full max-w-md overflow-hidden rounded-[28px] bg-white shadow-[0_24px_70px_rgba(23,26,44,0.08)]">
          {children}
        </article>
      </div>
    </main>
  );
}

function CarShareView({ view }: { view: PublicShareView }) {
  if (view.status === 'unavailable') {
    return (
      <ShareShell>
        <div className="px-6 py-8 text-center">
          <p className="text-[13px] font-extrabold uppercase tracking-[0.1em] text-[#4B3FD9]">Drevvy</p>
          <h1 className="mt-3 text-[32px] font-extrabold leading-tight tracking-[-0.035em]">{view.title}</h1>
          <p className="mt-3 text-[17px] leading-relaxed text-[#4E5568]">{view.description}</p>
          <div className="mt-8">
            <AppCta />
          </div>
        </div>
      </ShareShell>
    );
  }

  const facts = [view.mileageLabel, view.locationLabel].filter((fact): fact is string => !!fact);

  return (
    <ShareShell>
      {view.photoUrl ? (
        <div className="aspect-[16/10] bg-[#EEF1F7]">
          {/* eslint-disable-next-line @next/next/no-img-element -- dealer photo hosts are not a fixed remotePatterns list */}
          <img
            src={view.photoUrl}
            alt={view.title}
            referrerPolicy="no-referrer"
            decoding="async"
            className="h-full w-full object-cover"
          />
        </div>
      ) : null}
      <div className="px-6 py-6">
        <p className="text-[13px] font-extrabold uppercase tracking-[0.1em] text-[#4B3FD9]">On Drevvy</p>
        <h1 className="mt-2 text-[28px] font-extrabold leading-tight tracking-[-0.035em]">{view.title}</h1>
        {view.priceLabel ? (
          <p className="mt-4 text-[32px] font-extrabold tracking-[-0.03em]">
            <span className="mb-1 block text-[13px] font-semibold text-[#6A7086]">Asking price</span>
            {view.priceLabel}
          </p>
        ) : null}
        {facts.length > 0 ? (
          <p className="mt-3 text-[16px] font-semibold text-[#4E5568]">{facts.join(' · ')}</p>
        ) : null}
        <div className="mt-6">
          <AppCta />
        </div>
      </div>
    </ShareShell>
  );
}

export default async function CarSharePage({ params }: CarSharePageProps) {
  const listingId = await listingIdFrom(params);
  const view = await loadPublicShareListing(listingId, await requestIp());
  return <CarShareView view={view} />;
}
