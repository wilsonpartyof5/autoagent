import Link from 'next/link';

export const metadata = { title: 'Invite' };

export default function DealerInviteIndexPage() {
  return (
    <div className="g card" style={{ padding: 28, maxWidth: 640, margin: '40px auto', width: 'min(640px, calc(100% - 32px))' }}>
      <div className="h1">Open the link from your team</div>
      <p className="mut">
        An owner or GM copies an invite link for your work email. Sign in with that email, then open the link, or look under Invites after you sign in.
      </p>
      <p>
        <Link href="/dealer/login">Sign in</Link>
      </p>
    </div>
  );
}
