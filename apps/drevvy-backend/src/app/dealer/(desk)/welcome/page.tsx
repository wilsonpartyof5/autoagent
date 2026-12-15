import Link from 'next/link';

import { DEALER_HELP_EMAIL } from '@/lib/dealer/auth-sign-in';
import { requireDealerPageSession } from '@/lib/dealer/session';
import { dealerBookingLink, DEALER_VERIFICATION_BOOKING_URL } from '@/lib/dealer/verification';

export const metadata = { title: 'Get verified' };

export default async function DealerWelcomePage() {
  const session = await requireDealerPageSession();
  const rejected = session?.verificationStatus === 'rejected';
  const bookingUrl = dealerBookingLink(DEALER_VERIFICATION_BOOKING_URL);

  return (
    <div className="row" style={{ gridTemplateColumns: '1fr' }}>
      <div className="g card" style={{ padding: 28, maxWidth: 640 }}>
        <div className="h1">
          {rejected ? 'We’ll help you get verified' : 'Book a quick video call to get verified'}
        </div>
        <p className="mut" style={{ marginTop: 10 }}>
          {rejected
            ? 'Your dealership isn’t verified for shopper messages yet. A short welcome call is how we confirm who you are. Email us and we’ll set it up.'
            : 'Welcome to Drevvy. A short video call with us confirms your dealership, and then you can message shoppers. It is a hello, not a hurdle.'}
        </p>
        {rejected || !bookingUrl ? (
          <p style={{ marginTop: 16 }}>We’ll email you to set up a quick call.</p>
        ) : (
          <p style={{ marginTop: 16 }}>
            <a className="btn" href={bookingUrl}>
              Book a quick video call
            </a>
          </p>
        )}
        <p className="mut" style={{ marginTop: 16 }}>
          <Link href="/dealer/invites" style={{ color: 'var(--acc)' }}>Open an invite</Link>
          {' '}from your team, or{' '}
          <Link href="/dealer/join" style={{ color: 'var(--acc)' }}>ask to join</Link>
          {' '}if your work email matches the store’s website.
        </p>
        <p className="mut" style={{ marginTop: 16 }}>
          Need help?{' '}
          <a href={`mailto:${DEALER_HELP_EMAIL}`} style={{ color: 'var(--acc)' }}>
            {DEALER_HELP_EMAIL}
          </a>
        </p>
        {session && session.rooftops.length > 0 ? (
          <p className="mut" style={{ marginTop: 12 }}>
            You can look around the desk. Messages to shoppers stay off until you’re verified.{' '}
            <Link href="/dealer/inbox" style={{ color: 'var(--acc)' }}>
              Open inbox
            </Link>
          </p>
        ) : null}
      </div>
    </div>
  );
}
