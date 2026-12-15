import 'package:drevvy_dealer_app/auth/stub_login.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('release builds reject every code, including a well-formed one', () {
    for (final code in ['123456', '12345678', '000000', 'any-code', '']) {
      expect(
        dealerStubCodeAccepted(releaseMode: true, code: code),
        isFalse,
        reason: code,
      );
    }
    expect(dealerStubCodeAccepted(releaseMode: false, code: '123456'), isTrue);
    expect(dealerStubCodeAccepted(releaseMode: false, code: '12345678'), isFalse);
    expect(dealerStubCodeAccepted(releaseMode: false, code: 'abcdef'), isFalse);
  });
}