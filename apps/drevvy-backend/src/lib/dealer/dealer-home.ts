/**
 * Where a signed-in desk user lands.
 * A platform admin with no rooftop membership opens Global messaging.
 * Everyone else, including an admin who also has a rooftop, opens the inbox.
 */
export function dealerHomePath(session: {
  platformAdmin?: boolean;
  rooftops?: readonly unknown[];
}): '/dealer/global' | '/dealer/inbox' {
  if (session.platformAdmin === true && (session.rooftops?.length ?? 0) === 0) {
    return '/dealer/global';
  }
  return '/dealer/inbox';
}
