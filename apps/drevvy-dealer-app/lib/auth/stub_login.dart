/// The phone desk's local sign-in accepts an unchecked code only in debug.
/// A release build must fail closed: any code, including a well-formed one,
/// leaves the dealer signed out.
bool dealerStubCodeAccepted({
  required bool releaseMode,
  required String code,
}) {
  if (releaseMode) return false;
  return RegExp(r'^\d{6}$').hasMatch(code.trim());
}

const dealerStubLoginClosedMessage =
    'This build does not accept a demo code. Sign in on the dealer desk with the code we email you.';
