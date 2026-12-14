import type { Metadata } from 'next';

import { LoginForm } from '@/components/dealer/login-form';
import { dealerPasswordSignInEnabled } from '@/lib/dealer/password-sign-in-flag';

export const metadata: Metadata = { title: 'Sign in' };

export default function DealerLoginPage() {
  return <LoginForm passwordSignInEnabled={dealerPasswordSignInEnabled()} />;
}
