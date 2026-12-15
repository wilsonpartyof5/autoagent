/**
 * Where a signed-in desk user lands.
 * A platform admin with no rooftop membership opens Global messaging.
 * Everyone else, including an admin who also has a rooftop, opens the inbox.
 */
export function dealerHomePath(session: {
  platformAdmin?: boolean;
  rooftops?: readonly unknown[];
  verificationStatus?: string | null;
}): '/dealer/global' | '/dealer/inbox' | '/dealer/welcome' {
  if (session.platformAdmin === true && (session.rooftops?.length ?? 0) === 0) {
    return '/dealer/global';
  }
  if (session.verificationStatus === 'pending' || session.verificationStatus === 'rejected') {
    return '/dealer/welcome';
  }
  return '/dealer/inbox';
}
