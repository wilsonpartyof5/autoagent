'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { RooftopSwitcher } from '@/components/dealer/rooftop-switcher';
import { SignOutButton } from '@/components/dealer/sign-out-button';
import { ThemeToggle, useGlassTheme } from '@/components/glass/glass-theme';

const rail = [
  { href: '/dealer/inbox', label: 'Inbox', icon: '✉' },
  { href: '/dealer/analytics', label: 'Analytics', icon: '◔' },
  { href: '/dealer/team', label: 'Team', icon: '👥' },
  { href: '/dealer/rooftops', label: 'Rooftops', icon: '⌂' },
  { href: '/dealer/roles', label: 'Roles', icon: '⚿' },
  { href: '/dealer/billing', label: 'Billing', icon: '$' },
  { href: '/dealer/settings', label: 'Settings', icon: '⚙' },
];

const globalItem = { href: '/dealer/global', label: 'Global messaging', icon: '☰' };
const reviewItem = { href: '/dealer/review', label: 'Verify dealerships', icon: '✓' };
const reviewPill = { href: '/dealer/review', label: 'Verify' };

const pills = [
  { href: '/dealer/inbox', label: 'Inbox' },
  { href: '/dealer/analytics', label: 'Analytics' },
  { href: '/dealer/team', label: 'Management' },
  { href: '/dealer/settings', label: 'Settings' },
];

function activeHref(pathname: string, href: string): boolean {
  if (href === '/dealer/global') return pathname.startsWith('/dealer/global');
  if (href === '/dealer/inbox') {
    return pathname.startsWith('/dealer/inbox') || pathname.startsWith('/dealer/leads');
  }
  if (href === '/dealer/team') {
    return (
      pathname.startsWith('/dealer/team') ||
      pathname.startsWith('/dealer/rooftops') ||
      pathname.startsWith('/dealer/roles') ||
      pathname.startsWith('/dealer/billing')
    );
  }
  return pathname.startsWith(href);
}

function pageMeta(pathname: string, rooftopLabel: string): { crumb: string; title: string } {
  if (pathname.startsWith('/dealer/review')) {
    return { crumb: 'Platform admin', title: 'Verify dealerships' };
  }
  if (pathname.startsWith('/dealer/welcome')) {
    return { crumb: 'Dealer', title: 'Get verified' };
  }
  if (pathname.startsWith('/dealer/global')) {
    const detail = pathname !== '/dealer/global';
    return { crumb: 'Platform admin', title: detail ? 'Conversation' : 'Global messaging' };
  }
  if (pathname.startsWith('/dealer/leads')) {
    return { crumb: `Dealer · ${rooftopLabel}`, title: 'Conversation' };
  }
  if (pathname.startsWith('/dealer/analytics')) {
    return { crumb: `Dealer · ${rooftopLabel}`, title: 'Analytics' };
  }
  if (pathname.startsWith('/dealer/team')) {
    return { crumb: 'Management › Team', title: 'Team' };
  }
  if (pathname.startsWith('/dealer/rooftops')) {
    return { crumb: 'Management › Rooftops', title: 'Rooftops' };
  }
  if (pathname.startsWith('/dealer/roles')) {
    return { crumb: 'Management › Roles', title: 'Roles' };
  }
  if (pathname.startsWith('/dealer/billing')) {
    return { crumb: 'Owner/GM · Billing', title: 'Billing' };
  }
  if (pathname.startsWith('/dealer/settings')) {
    return { crumb: `Dealer · ${rooftopLabel}`, title: 'Settings' };
  }
  return { crumb: `Dealer · ${rooftopLabel}`, title: 'Inbox' };
}

export function DealerShell({
  children,
  initials = 'D',
  platformAdmin = false,
  hasRooftop = true,
}: {
  children: ReactNode;
  initials?: string;
  platformAdmin?: boolean;
  hasRooftop?: boolean;
}) {
  const pathname = usePathname();
  const { rooftopLabel } = useGlassTheme();
  const meta = pageMeta(pathname, rooftopLabel);
  const onLead = pathname.startsWith('/dealer/leads');
  const adminOnly = platformAdmin && !hasRooftop;
  const railItems = adminOnly
    ? [globalItem, reviewItem]
    : platformAdmin
      ? [rail[0], globalItem, reviewItem, ...rail.slice(1)]
      : rail;
  const pillItems = adminOnly
    ? [{ href: '/dealer/global', label: 'Global messaging' }, reviewPill]
    : platformAdmin
      ? [pills[0], { href: '/dealer/global', label: 'Global messaging' }, reviewPill, ...pills.slice(1)]
      : pills;
  const homeHref = adminOnly ? '/dealer/global' : '/dealer/inbox';

  return (
    <div className="app">
      <nav className="rail g" aria-label="Dealer">
        <Link className="logo" href={homeHref} aria-label="Drevvy Desk">
          D
        </Link>
        {railItems.map(item => (
          <Link
            key={item.href}
            href={item.href}
            title={item.label}
            className={`ic${activeHref(pathname, item.href) ? ' on' : ''}`}
            aria-current={activeHref(pathname, item.href) ? 'page' : undefined}
          >
            {item.icon}
          </Link>
        ))}
        <div style={{ flex: 1 }} />
        <SignOutButton className="ic">⎋</SignOutButton>
      </nav>
      <div className="main">
        <header className="top g">
          <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
            <div className="wm">
              Drevvy <span>Dealer</span>
            </div>
            <RooftopSwitcher />
          </div>
          <div className={`pills${onLead ? ' max-md:hidden' : ''}`}>
            {pillItems.map(item => (
              <Link
                key={item.href}
                href={item.href}
                className={`pill${activeHref(pathname, item.href) ? ' on' : ''}`}
                aria-current={activeHref(pathname, item.href) ? 'page' : undefined}
              >
                {item.label}
              </Link>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <ThemeToggle />
            <div className="av">{initials}</div>
          </div>
        </header>
        <div className="hd">
          <div>
            <div className="crumb">{meta.crumb}</div>
            <div className="h1">{meta.title}</div>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}
