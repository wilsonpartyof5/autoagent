import type { Metadata } from 'next';

import { StartForm } from '@/components/dealer/start-form';

export const metadata: Metadata = { title: 'Open your dealer desk' };

export default function DealerStartPage() {
  return <StartForm />;
}
