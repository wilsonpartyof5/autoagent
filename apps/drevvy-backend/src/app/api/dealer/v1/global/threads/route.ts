import { handleListGlobalThreads, liveGlobalMessagingDeps } from '@/lib/dealer/global-messaging';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return handleListGlobalThreads(request, liveGlobalMessagingDeps);
}
