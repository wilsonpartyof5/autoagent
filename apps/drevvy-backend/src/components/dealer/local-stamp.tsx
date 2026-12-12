'use client';

import { useSyncExternalStore } from 'react';

import { formatLocalStamp } from '@/lib/dealer/format';

function subscribe(): () => void {
  return () => {};
}

/**
 * Server and hydration render an invisible reserved string so the markup matches.
 * After hydration the snapshot is the viewer's local zone.
 */
export function LocalStamp({ iso }: { iso: string }) {
  const local = useSyncExternalStore(
    subscribe,
    () => formatLocalStamp(iso),
    () => '',
  );
  const reserved = formatLocalStamp(iso, 'UTC');
  return (
    <time dateTime={iso} style={{ visibility: local ? 'visible' : 'hidden' }}>
      {local || reserved}
    </time>
  );
}
