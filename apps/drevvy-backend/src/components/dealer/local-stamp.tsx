'use client';

import { useSyncExternalStore } from 'react';

import {
  dealerTimeZone,
  formatDealerActivityTime,
  formatLocalStamp,
} from '@/lib/dealer/format';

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

/**
 * Last-message time for an inbox row.
 * Today is a clock time. Older messages are a month and day.
 * The zone is the dealership's when one is stored, otherwise America/New_York.
 * The server render keeps a stable full stamp hidden until the client knows "today".
 */
export function ActivityStamp({
  iso,
  timeZone,
}: {
  iso: string;
  timeZone?: string | null;
}) {
  const zone = dealerTimeZone(timeZone);
  const local = useSyncExternalStore(
    subscribe,
    () => formatDealerActivityTime(iso, new Date(), zone),
    () => '',
  );
  const reserved = formatLocalStamp(iso, zone);
  return (
    <time
      className="mut thread-time"
      dateTime={iso}
      style={{ visibility: local ? 'visible' : 'hidden' }}
    >
      {local || reserved}
    </time>
  );
}
