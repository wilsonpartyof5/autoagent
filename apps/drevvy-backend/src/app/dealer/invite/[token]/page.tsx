import Link from 'next/link';

import { AcceptInviteLink } from '@/components/dealer/accept-invite-link';

export const metadata = { title: 'Accept invite' };

export default async function DealerInvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (token === 'demo') {
    return (
      <div className="g card" style={{ padding: 28, maxWidth: 640, margin: '40px auto', width: 'min(640px, calc(100% - 32px))' }}>
        <div className="h1">That preview invite is closed</div>
        <p className="mut">Ask an owner or GM for an invite link, then sign in with your work email.</p>
        <p><Link href="/dealer/login">Sign in</Link></p>
      </div>
    );
  }
  return <AcceptInviteLink token={token} />;
}
