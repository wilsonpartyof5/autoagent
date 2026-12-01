import { handleReadGlobalThread, liveGlobalMessagingDeps } from '@/lib/dealer/global-messaging';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ dealId: string }> },
) {
  const { dealId } = await context.params;
  return handleReadGlobalThread(request, dealId, liveGlobalMessagingDeps);
}
