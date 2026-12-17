import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import '../../core/config/api_config_exception.dart';
import '../analytics/product_analytics.dart';
import '../models/models.dart';
import '../services/ask_endpoint.dart';
import '../services/consumer_deals_endpoint.dart';
import '../services/market_intel_endpoint.dart';
import '../services/credits_endpoint.dart';
import '../services/deal_chips_endpoint.dart';
import '../services/key_spend_endpoint.dart';
import '../services/purchase_config.dart';
import '../services/purchase_service.dart';
import '../services/purchase_service_factory.dart';
import '../services/rooftop_match_endpoint.dart';
import '../services/saved_cars_endpoint.dart';
import '../services/shopper_profile_endpoint.dart';
import '../services/shopper_session_store.dart';
import '../../core/theme/drevvy_tokens.dart';

/// A profile, credit, saved-car, or deal request finished after sign-out or
/// an account switch. Callers leave the current account unchanged.
class StaleAccountException implements Exception {
  const StaleAccountException();

  @override
  String toString() => 'The account changed before this request finished.';
}

/// Why [DemoRepository.startDealerConversation] did not open a chat.
enum DealerConversationNotice {
  offNetwork,
  needsKey,
  unreachable,
  failed,
  signedOut,
}

extension DealerConversationNoticeCopy on DealerConversationNotice {
  String get plainCopy => switch (this) {
    DealerConversationNotice.offNetwork =>
      'This dealer is not on Drevvy. Your key was not used.',
    DealerConversationNotice.needsKey => 'You need a key to text this dealer.',
    DealerConversationNotice.unreachable =>
      'Drevvy could not reach the dealer. Try again.',
    DealerConversationNotice.failed =>
      'Drevvy could not start this chat. Try again.',
    DealerConversationNotice.signedOut => 'Sign in to text this dealer.',
  };
}

/// Messages from one thread read, plus a plain error when the read failed.
class DealThreadRefresh {
  const DealThreadRefresh({required this.messages, this.error});

  final List<DealThreadMessage> messages;
  final String? error;
}

/// Demo repository with realistic mock data modeled after MarketCheck API fields.
/// This allows for easy swap to the real backend later.
///
/// One-time key packs. Two spends from the same balance:
/// - Key A: market intel + save (not refunded)
/// - Key B: in-network dealer conversation (refunded on 7-day no-reply or sold)
///
/// Live mode calls the Drevvy backend through the endpoint classes passed in
/// (credits, saved cars, market intel, Ask, and more). Demo mode keeps the
/// sample data below.
class DemoRepository {
  DemoRepository({
    PurchaseConfig? config,
    PurchaseService? purchaseService,
    CreditsEndpoint? credits,
    RooftopMatchEndpoint? rooftopMatch,
    KeySpendEndpoint? keySpend,
    DealChipsEndpoint? dealChips,
    SavedCarsEndpoint? savedCars,
    ShopperProfileEndpoint? profile,
    ConsumerDealsEndpoint? consumerDeals,
    MarketIntelEndpoint? marketIntel,
    AskEndpoint? ask,
    http.Client? httpClient,
    this._networkDelay = const Duration(milliseconds: 500),
    CarCreditBalance? initialBalance,
    bool? miSpendEnabled,
  }) {
    final resolved = config ?? PurchaseConfig.fromEnvironment();
    _live = resolved.isLive;
    _miSpendEnabled =
        miSpendEnabled ??
        const bool.fromEnvironment('DREVVY_MI_SPEND', defaultValue: false);
    _marketIntel =
        marketIntel ??
        MarketIntelEndpoint.fromConfig(resolved, client: httpClient);
    _credits =
        credits ?? CreditsEndpoint.fromConfig(resolved, client: httpClient);
    _ask = ask ?? AskEndpoint.fromConfig(resolved, client: httpClient);
    _purchaseService = purchaseService ?? buildPurchaseService(resolved);
    _rooftopMatch =
        rooftopMatch ??
        RooftopMatchEndpoint.fromConfig(resolved, client: httpClient);
    _keySpend =
        keySpend ?? KeySpendEndpoint.fromConfig(resolved, client: httpClient);
    _dealChips =
        dealChips ?? DealChipsEndpoint.fromConfig(resolved, client: httpClient);
    _savedCarsEndpoint =
        savedCars ?? SavedCarsEndpoint.fromConfig(resolved, client: httpClient);
    _profile =
        profile ??
        ShopperProfileEndpoint.fromConfig(resolved, client: httpClient);
    _consumerDeals =
        consumerDeals ??
        ConsumerDealsEndpoint.fromConfig(resolved, client: httpClient);
    if (initialBalance != null) {
      _creditBalance = initialBalance;
      _balanceKnown = true;
    } else if (_live) {
      _creditBalance = const CarCreditBalance.withBalance(0);
      _balanceKnown = false;
      _savedCarsInitialized = true;
      _currentUser = _signedOutLiveUser;
      if (!resolved.apiBaseUrl.trim().isNotEmpty) {
        _creditNotice = apiNotConfiguredMessage;
      }
    }
  }

  late final bool _live;
  late final bool _miSpendEnabled;
  late final MarketIntelEndpoint _marketIntel;
  final Map<String, MarketIntelBrief> _marketBriefs = {};
  String? _marketIntelFailure;
  String? _marketIntelFailureAction;
  bool _marketIntelRecheck = false;
  int? _lastUnlockBalance;
  bool _lastUnlockRefunded = false;
  bool _lastUnlockHeld = false;

  /// Live mode, including a live build whose API origin is still empty.
  bool get isLive => _live;

  /// Live builds keep market-intel spend off unless the sim passes
  /// `--dart-define=DREVVY_MI_SPEND=true` (or the constructor override).
  bool get marketIntelSpendEnabled => !_live || _miSpendEnabled;

  MarketIntelBrief? marketBriefFor(String listingId) =>
      _marketBriefs[listingId];

  /// Shopper copy for the last live unlock that did not store a card.
  /// The key-back line is used only when the server confirmed the refund.
  String? get marketIntelFailure => _marketIntelFailure;

  String? get marketIntelFailureAction => _marketIntelFailureAction;

  /// True when the next tap should look again and must not spend a key.
  bool get marketIntelRecheck => _marketIntelRecheck;

  int? get lastUnlockBalance => _lastUnlockBalance;

  bool get lastUnlockRefunded => _lastUnlockRefunded;

  bool get lastUnlockHeld => _lastUnlockHeld;

  /// Shown when live mode cannot confirm a key balance. Null in demo mode.
  String? _creditNotice;
  String? get creditNotice => _creditNotice;

  /// A live balance is known only after the server has loaded or confirmed it.
  bool get balanceKnown => _balanceKnown;

  /// True after a balance for this account was loaded or granted. A live
  /// zero from sign-out, a failed read, or a build that has not loaded
  /// credits yet is not a confirmed balance and is not a before-value for
  /// a restore delta.
  bool _balanceKnown = true;

  static final DemoRepository instance = _createInstance();

  static DemoRepository _createInstance() {
    final repo = DemoRepository();
    ShopperSessionStore.instance.onSessionCleared = repo.clearSignedInState;
    ShopperSessionStore.instance.onIdentityChanged = repo.noteSignedInIdentity;
    return repo;
  }

  final Duration _networkDelay;
  late final CreditsEndpoint _credits;
  late final PurchaseService _purchaseService;
  late final RooftopMatchEndpoint _rooftopMatch;
  late final KeySpendEndpoint _keySpend;
  late final DealChipsEndpoint _dealChips;
  late final SavedCarsEndpoint _savedCarsEndpoint;
  late final ShopperProfileEndpoint _profile;
  late final ConsumerDealsEndpoint _consumerDeals;

  /// Set when the last [startDealerConversation] did not open a chat.
  DealerConversationNotice? _lastConversationNotice;
  DealerConversationNotice? get lastConversationNotice =>
      _lastConversationNotice;

  /// Last live deals-list failure. Null after a successful read.
  String? _dealsLoadError;
  String? get dealsLoadError => _dealsLoadError;

  bool get _loadsRemoteDeals => _consumerDeals is HttpConsumerDealsEndpoint;

  /// Chips route for an in-network deal. Missing base URL keeps the opener pair.
  DealChipsEndpoint get dealChips => _dealChips;

  /// Deal id for a listing that already has an in-network conversation.
  final Map<String, String> _conversationDealIds = {};

  /// Messages this shopper has placed on a deal thread.
  final Map<String, List<DealThreadMessage>> _dealThreads = {};

  String? dealIdForListing(String listingId) {
    final known = _conversationDealIds[listingId];
    if (known != null) return known;
    _ensureDealsLoaded();
    for (final deal in _deals) {
      if (deal.listingId == listingId) return deal.id;
    }
    return null;
  }

  /// Deal already opened for this listing. A second Ask must not post again.
  Deal? _dealForStartedListing(String listingId) {
    final id = dealIdForListing(listingId);
    if (id == null) return null;
    for (final deal in _deals) {
      if (deal.id == id) return deal;
    }
    return null;
  }

  List<DealThreadMessage> dealThread(String dealId) {
    return List<DealThreadMessage>.unmodifiable(
      _dealThreads[dealId] ?? const [],
    );
  }

  void rememberDealMessage(
    String dealId, {
    String? author,
    required String body,
  }) {
    final trimmed = body.trim();
    if (trimmed.isEmpty) return;
    final current = _dealThreads[dealId] ?? const <DealThreadMessage>[];
    _dealThreads[dealId] = [
      ...current,
      DealThreadMessage(author: author ?? 'shopper', body: trimmed),
    ];
  }

  /// Listings that have spent Key A (market intel + save).
  final Set<String> _marketIntelUnlocked = {};

  /// Listings that have spent Key B (in-network conversation).
  final Set<String> _conversationStarted = {};

  /// Off-network OTD requests captured for analytics review.
  final Set<String> _otdRequested = {};

  int _accountGeneration = 0;

  _AccountEpoch _captureAccount() {
    return _AccountEpoch(
      generation: _accountGeneration,
      userId: _sessionUserId(
        ShopperSessionStore.instance.session?.consumerUserId,
      ),
      token: ShopperSessionStore.instance.accessToken,
    );
  }

  bool _accountStill(_AccountEpoch epoch) {
    final current = _captureAccount();
    return epoch.generation == current.generation &&
        epoch.userId == current.userId &&
        epoch.token == current.token;
  }

  /// Purchase and restore writes follow the same generation as the rest of
  /// the account. Demo ignores the shared session token so an unrelated
  /// sign-in does not drop a sample purchase. Live also requires the same
  /// user and access token.
  bool _billingStill(_AccountEpoch epoch) {
    if (_accountGeneration != epoch.generation) return false;
    if (!_live) return true;
    return _accountStill(epoch);
  }

  static String? _sessionUserId(String? value) {
    final trimmed = value?.trim();
    if (trimmed == null || trimmed.isEmpty) return null;
    return trimmed;
  }

  /// Shop listens so "Run again" from the menu or account sheet opens results.
  void Function(SavedSearch search)? onSavedSearchRun;

  /// Saved and Deals tabs listen so a heart tap or unlock shows up immediately.
  final ValueNotifier<int> savedDealsTick = ValueNotifier<int>(0);

  void _bumpLists() {
    savedDealsTick.value++;
  }

  // Simulated delay for realistic loading states.
  // A zero wait must not schedule a timer. Tests that build a screen and
  // stop would otherwise fail with a pending zero-duration timer.
  Future<T> _delay<T>(T value, [Duration? duration]) async {
    final wait = duration ?? _networkDelay;
    if (wait > Duration.zero) await Future.delayed(wait);
    return value;
  }

  // ============== USER ==============

  User? _currentUser;

  Future<User> getCurrentUser() async {
    if (_live) {
      _currentUser ??= _signedOutLiveUser;
    } else {
      _currentUser ??= _demoUser;
    }
    await _delay(null);
    if (_live) _currentUser ??= _signedOutLiveUser;
    _currentUser ??= _demoUser;
    return _currentUser!;
  }

  /// Loads the profile id and the server balance and saved cars.
  /// A profile miss keeps the neutral signed-in label. It never becomes Dana.
  /// A sign-out or account switch before the responses return keeps the
  /// account those responses no longer belong to.
  Future<User> refreshLiveAccount() async {
    if (!_live) return getCurrentUser();
    final epoch = _captureAccount();
    if (epoch.token == null) {
      if (_accountStill(epoch)) _currentUser = _signedOutLiveUser;
      return _currentUser ?? _signedOutLiveUser;
    }
    var userId = epoch.userId ?? '';
    try {
      final profile = await _profile.fetch();
      if (!_accountStill(epoch)) return _currentUser ?? _signedOutLiveUser;
      userId = profile.consumerUserId;
    } on ApiConfigException {
      if (!_accountStill(epoch)) return _currentUser ?? _signedOutLiveUser;
    }
    if (!_accountStill(epoch)) return _currentUser ?? _signedOutLiveUser;
    _currentUser = _signedInLiveUser(userId);
    await pullSignedInBalance();
    if (!_accountStill(epoch)) return _currentUser ?? _signedOutLiveUser;
    try {
      await getSavedCars();
    } on SavedCarsException {
      // The saved tab shows the error and a retry for this same account.
    } on StaleAccountException {
      return _currentUser ?? _signedOutLiveUser;
    }
    if (!_accountStill(epoch)) return _currentUser ?? _signedOutLiveUser;
    return _currentUser!;
  }

  /// The signed-in shopper changed. Live mode drops the previous account
  /// immediately, including deals, so a late response cannot restore it.
  void noteSignedInIdentity() {
    if (!_live) return;
    _accountGeneration++;
    final userId = _sessionUserId(
      ShopperSessionStore.instance.session?.consumerUserId,
    );
    _clearLiveAccount();
    if (userId != null && ShopperSessionStore.instance.accessToken != null) {
      _currentUser = _signedInLiveUser(userId);
    }
    _bumpLists();
  }

  /// Drops the signed-in account. Live mode does not fall back to Dana or
  /// the seeded key balance. Demo mode restores the labeled sample shopper.
  void clearSignedInState() {
    _accountGeneration++;
    _marketIntelUnlocked.clear();
    _marketBriefs.clear();
    _clearMarketIntelFailure();
    _lastUnlockBalance = null;
    _lastUnlockRefunded = false;
    _lastUnlockHeld = false;
    _conversationStarted.clear();
    _otdRequested.clear();
    _savedListings.clear();
    _savedCarsError = null;
    _creditLedger.clear();
    _conversationDealIds.clear();
    _dealThreads.clear();
    if (_live) {
      _clearLiveAccount();
    } else {
      _currentUser = null;
      _starterGranted = false;
      _creditBalance = const CarCreditBalance.withBalance(6);
      _creditNotice = null;
      _savedCars = [];
      _savedCarsInitialized = false;
    }
    _bumpLists();
  }

  void _clearLiveAccount() {
    _resetLiveAsk();
    _currentUser = _signedOutLiveUser;
    _creditBalance = const CarCreditBalance.withBalance(0);
    _balanceKnown = false;
    _creditNotice = null;
    _starterGranted = true;
    _savedCars = [];
    _savedCarsInitialized = true;
    _savedCarsError = null;
    _savedListings.clear();
    _marketIntelUnlocked.clear();
    _marketBriefs.clear();
    _clearMarketIntelFailure();
    _lastUnlockBalance = null;
    _lastUnlockRefunded = false;
    _lastUnlockHeld = false;
    _conversationStarted.clear();
    _otdRequested.clear();
    _creditLedger.clear();
    _conversationDealIds.clear();
    _dealThreads.clear();
    _deals = [];
    _dealsSeeded = true;
    _dealsLoadError = null;
    _lastConversationNotice = null;
  }

  Future<User> updateUser(User user) async {
    _currentUser = user;
    return _delay(user);
  }

  /// Clears the in-memory demo shopper so tests can start from the seed user.
  void resetDemoUser() {
    _currentUser = null;
    _starterGranted = false;
  }

  /// Grants [starterFreeKeys] once. If the demo balance already covers that
  /// amount, this only records the grant so first-run does not stack keys.
  Future<bool> grantStarterKeys() async {
    if (_live) return false;
    if (_starterGranted) return false;
    _starterGranted = true;
    if (_creditBalance.balance >= starterFreeKeys) {
      return true;
    }
    final needed = starterFreeKeys - _creditBalance.balance;
    _creditLedger.add(
      CreditLedgerEntry(
        id: 'starter_grant',
        userId: _currentUser?.id ?? 'user_demo_001',
        delta: needed,
        reason: CreditReason.starterGrant,
        createdAt: DateTime.now(),
        rcEventId: 'starter_grant',
      ),
    );
    _creditBalance = _creditBalance.copyWith(
      balance: _creditBalance.balance + needed,
    );
    _reportBalance('starter_grant', needed);
    return true;
  }

  static const signedInShopperLabel = 'Signed in';
  static const signedOutShopperLabel = 'Not signed in';

  static final _signedOutLiveUser = User(
    id: 'signed_out',
    firstName: signedOutShopperLabel,
    email: '',
    nameIsKnown: false,
    entitlement: Entitlement.free,
    usage: Usage(used: 0, cap: 0, resetsOn: DateTime.utc(2026)),
  );

  static User _signedInLiveUser(String consumerUserId) {
    final id = consumerUserId.trim().isEmpty
        ? 'signed_in'
        : consumerUserId.trim();
    return User(
      id: id,
      firstName: signedInShopperLabel,
      email: '',
      nameIsKnown: false,
      entitlement: Entitlement.free,
      usage: Usage(used: 0, cap: 0, resetsOn: DateTime.utc(2026)),
    );
  }

  static final _demoUser = User(
    id: 'user_demo_001',
    firstName: 'Dana',
    email: 'dana.w@example.com',
    entitlement:
        Entitlement.free, // v1.7: No longer uses Pro; credits gate unlock
    usage: Usage(
      used: 0,
      cap: 0,
      resetsOn: DateTime.now(), // Obsolete in v1.7
    ),
    prefs: const UserPrefs(
      budgetOtd: 40000,
      bodyTypes: ['SUV', 'Sedan'],
      tradeIn: TradeInPref.unsure,
      payment: PaymentPref.unsure,
      radius: 50,
    ),
    notificationPrefs: const NotificationPrefs(
      enabled: true,
      hidePricesOnLockScreen: false,
    ),
    locationState: LocationState.granted,
    zipCode: '94105',
  );

  // ============== CAR CREDITS (v1.7) ==============

  /// Credit ledger for audit trail.
  final List<CreditLedgerEntry> _creditLedger = [];

  /// Current balance computed from ledger. Start with demo credits.
  CarCreditBalance _creditBalance = const CarCreditBalance.withBalance(6);

  /// Three free keys on first begin. Distinct from a pack purchase.
  static const starterFreeKeys = 3;

  bool _starterGranted = false;

  /// Server-driven avg_savings config shown beside key packs.
  final AvgSavingsConfig _avgSavingsConfig = const AvgSavingsConfig(
    value: '3–5%',
    label: 'Buyers who compare out-the-door quotes from several dealers typically save 3–5% off the first price they\'re quoted.',
    source: 'CarEdge, State of Dealer Fees 2026',
    kind: 'market',
  );

  /// Get current key balance.
  Future<CarCreditBalance> getCreditBalance() async {
    await _delay(null);
    return _creditBalance;
  }

  /// Replaces the local balance with `GET /api/consumer/credits`.
  /// The server grants the 3 starter keys when the profile is created.
  /// A miss leaves the demo balance alone.
  Future<bool> pullSignedInBalance() async {
    final epoch = _captureAccount();
    final remote = await _readCredits(_credits.fetchBalance, epoch);
    if (!_accountStill(epoch)) return false;
    if (remote == null) {
      if (_live) {
        _creditNotice ??= 'Key balance is unavailable.';
        _creditBalance = const CarCreditBalance.withBalance(0);
        _balanceKnown = false;
      }
      return false;
    }
    _creditNotice = null;
    _balanceKnown = true;
    _creditBalance = remote;
    _starterGranted = true;
    _bumpLists();
    return true;
  }

  Future<CarCreditBalance?> _readCredits(
    Future<CarCreditBalance?> Function() read,
    _AccountEpoch epoch,
  ) async {
    try {
      final balance = await read();
      if (!_accountStill(epoch)) return null;
      return balance;
    } on ApiConfigException catch (error) {
      if (_accountStill(epoch)) _creditNotice = error.message;
      return null;
    }
  }

  /// Get credit ledger entries for this user.
  Future<List<CreditLedgerEntry>> getCreditLedger() async {
    return _delay(List.unmodifiable(_creditLedger));
  }

  /// Get avg_savings config. Returns null if unavailable (hide stat in UI).
  Future<AvgSavingsConfig?> getAvgSavingsConfig() async {
    return _delay(_avgSavingsConfig);
  }

  /// Get the purchase service.
  PurchaseService get purchaseService => _purchaseService;

  bool _purchaseBusy = false;

  /// Purchase a key pack. A live purchase is success only after the credits
  /// route returns a balance. Cancellation, a pending payment, a store error,
  /// and a failed grant leave the previous balance in place.
  Future<PurchaseResult> purchasePack(CarPackType packType) async {
    if (_purchaseBusy) {
      return const PurchaseError(
        message: 'A purchase is already in progress.',
        code: 'in_flight',
      );
    }
    _purchaseBusy = true;
    final epoch = _captureAccount();
    try {
      ProductAnalytics.instance.track(AnalyticsEvents.packSelected, {
        'pack_id': packType.productId,
        'pack_size': packType.cars,
        'pack_mix': CarPackType.packMix,
        'price': packType.priceUsd,
        'currency': 'USD',
        'stage': 'purchase',
      });
      await _purchaseService.initialize();
      final result = await _purchaseService.purchasePack(packType);
      if (!_billingStill(epoch)) {
        return const PurchaseError(
          message: 'The account changed before this purchase finished.',
          code: 'stale_account',
        );
      }
      if (result is! PurchaseSuccess) {
        _trackPurchaseFailed(packType, result);
        return result;
      }
      final confirmed = await _recordPurchase(result, epoch);
      if (!_billingStill(epoch)) {
        return const PurchaseError(
          message: 'The account changed before this purchase finished.',
          code: 'stale_account',
        );
      }
      if (confirmed == null) {
        _trackPurchaseFailed(
          packType,
          const PurchaseError(message: '', code: 'credits_unconfirmed'),
        );
        return PurchaseError(
          message: _creditNotice ?? 'Drevvy could not add these keys.',
          code: 'credits_unconfirmed',
        );
      }
      ProductAnalytics.instance.track(AnalyticsEvents.purchaseCompleted, {
        'pack_id': packType.productId,
        'pack_size': packType.cars,
        'pack_mix': CarPackType.packMix,
        'price': packType.priceUsd,
        'currency': 'USD',
      });
      return confirmed;
    } finally {
      _purchaseBusy = false;
    }
  }

  void _trackPurchaseFailed(CarPackType packType, PurchaseResult result) {
    ProductAnalytics.instance.track(AnalyticsEvents.purchaseFailed, {
      'pack_id': packType.productId,
      'pack_size': packType.cars,
      'pack_mix': CarPackType.packMix,
      'reason': switch (result) {
        PurchaseCancelled() => 'cancelled',
        PurchasePending() => 'pending',
        PurchaseError(:final code) => code ?? 'store_error',
        PurchaseSuccess() => 'store_error',
      },
    });
  }

  /// Spend the market-intelligence + save key (Key A).
  /// Dealer-conversation is a separate key (see [KeySpend]).
  bool spendCredit(String dealId) {
    return _spendKey(CreditReason.unlock, dealId: dealId);
  }

  bool spendMarketIntelKey(String listingId) {
    if (_marketIntelUnlocked.contains(listingId)) return true;
    final spent = _spendKey(CreditReason.marketIntel, listingId: listingId);
    if (spent) _marketIntelUnlocked.add(listingId);
    return spent;
  }

  bool spendConversationKey(String listingId, {String? dealId}) {
    if (_conversationStarted.contains(listingId)) return true;
    final spent = _spendKey(
      CreditReason.dealerConversation,
      listingId: listingId,
      dealId: dealId,
    );
    if (spent) _conversationStarted.add(listingId);
    return spent;
  }

  bool _spendKey(CreditReason reason, {String? dealId, String? listingId}) {
    if (!_creditBalance.canUnlock) return false;

    final entry = CreditLedgerEntry(
      id: 'ledger_${DateTime.now().millisecondsSinceEpoch}',
      userId: _currentUser?.id ?? 'user_demo_001',
      delta: -1,
      reason: reason,
      createdAt: DateTime.now(),
      dealId: dealId,
      listingId: listingId,
    );
    _creditLedger.add(entry);

    _creditBalance = _creditBalance.copyWith(
      balance: _creditBalance.balance - 1,
      totalSpent: _creditBalance.totalSpent + 1,
    );
    _reportBalance(reason.name, -1);

    return true;
  }

  bool hasUnlockedMarketIntel(String listingId) =>
      marketIntelSpendEnabled && _marketIntelUnlocked.contains(listingId);

  bool hasStartedConversation(String listingId) =>
      _conversationStarted.contains(listingId);

  bool hasRequestedOtd(String listingId) => _otdRequested.contains(listingId);

  Future<RooftopMatch> getRooftopMatch(Listing listing) async {
    final epoch = _live ? _captureAccount() : null;
    final match = await _rooftopMatch.match(listing);
    if (epoch != null && !_accountStill(epoch)) {
      return const RooftopMatch.unavailable();
    }
    ProductAnalytics.instance.track(AnalyticsEvents.rooftopMatchResolved, {
      'listing_id': listing.id,
      'matched': match.matched,
      if (match.rooftopId != null) 'rooftop_id': match.rooftopId,
      'source': match.source.name,
    });
    await _delay(null);
    if (epoch != null && !_accountStill(epoch)) {
      return const RooftopMatch.unavailable();
    }
    return match;
  }

  Future<void> refreshMarketIntel(String listingId) async {
    if (!marketIntelSpendEnabled || !_live) return;
    final read = await _marketIntel.read(listingId);
    if (read == null || !read.unlocked || read.brief == null) return;
    _marketIntelUnlocked.add(listingId);
    _marketBriefs[listingId] = read.brief!;
    _clearMarketIntelFailure();
  }

  /// Looks again at a stored card. Does not spend a key.
  Future<bool> recheckMarketIntel(String listingId) async {
    if (!marketIntelSpendEnabled || !_live) {
      return _marketIntelUnlocked.contains(listingId);
    }
    final read = await _marketIntel.read(listingId);
    if (read != null && read.unlocked && read.brief != null) {
      _marketIntelUnlocked.add(listingId);
      _marketBriefs[listingId] = read.brief!;
      _clearMarketIntelFailure();
      _lastUnlockHeld = false;
      return true;
    }
    _marketIntelFailure = KeySpend.marketIntelStillChecking;
    _marketIntelFailureAction = KeySpend.marketIntelCheckAgain;
    _marketIntelRecheck = true;
    return false;
  }

  Future<bool> unlockMarketIntel(Listing listing) async {
    if (!marketIntelSpendEnabled) return false;
    _clearMarketIntelFailure();
    final remote = await _keySpend.spendMarketSave(listing);
    if (_refusesLocalKeySpend(remote)) {
      if (remote.ok) {
        _marketIntelUnlocked.add(listing.id);
        if (remote.brief != null) _marketBriefs[listing.id] = remote.brief!;
        if (remote.balance != null) _creditBalance = remote.balance!;
        _lastUnlockBalance = remote.balance?.balance;
        _lastUnlockRefunded = false;
        _lastUnlockHeld = false;
        await saveCar(listing, source: 'market_intel');
        ProductAnalytics.instance.track(AnalyticsEvents.marketIntelUnlocked, {
          'listing_id': listing.id,
          'source': 'live',
        });
      } else if (_live) {
        _rememberUnlockFailure(remote);
      }
      return remote.ok;
    }
    if (!spendMarketIntelKey(listing.id)) return false;
    await saveCar(listing, source: 'market_intel');
    ProductAnalytics.instance.track(AnalyticsEvents.marketIntelUnlocked, {
      'listing_id': listing.id,
      'source': 'stub',
    });
    return true;
  }

  void _clearMarketIntelFailure() {
    _marketIntelFailure = null;
    _marketIntelFailureAction = null;
    _marketIntelRecheck = false;
  }

  void _rememberUnlockFailure(KeySpendResult remote) {
    _lastUnlockBalance = remote.balance?.balance ?? _lastUnlockBalance;
    _lastUnlockRefunded = remote.refunded;
    _lastUnlockHeld =
        remote.held ||
        remote.errorCode == 'unreachable' ||
        remote.statusCode == 0;
    if (remote.refunded) {
      _marketIntelFailure = KeySpend.marketIntelKeyBack;
      _marketIntelFailureAction = KeySpend.marketIntelRetry;
      _marketIntelRecheck = false;
      if (remote.balance != null) _creditBalance = remote.balance!;
      return;
    }
    if (_lastUnlockHeld) {
      _marketIntelFailure = KeySpend.marketIntelStillChecking;
      _marketIntelFailureAction = KeySpend.marketIntelCheckAgain;
      _marketIntelRecheck = true;
      return;
    }
    _marketIntelFailure = KeySpend.marketIntelNotConfirmed;
    _marketIntelFailureAction = KeySpend.marketIntelCheckAgain;
    _marketIntelRecheck = true;
  }

  Future<Deal?> startDealerConversation(
    Listing listing,
    RooftopMatch match, {
    String? templateId,
    String? message,
  }) async {
    _lastConversationNotice = null;
    if (!_mayStartConversation(match)) {
      _lastConversationNotice = match.classifiedOffNetwork
          ? DealerConversationNotice.offNetwork
          : DealerConversationNotice.failed;
      return null;
    }
    if (hasStartedConversation(listing.id)) {
      return _dealForStartedListing(listing.id);
    }
    final epoch = _captureAccount();
    final remote = await _keySpend.startConversation(
      listing: listing,
      match: match,
      templateId: templateId,
      message: message,
    );
    if (!_accountStill(epoch)) return null;
    if (_refusesLocalKeySpend(remote)) {
      if (!remote.ok || remote.dealId == null || remote.dealId!.isEmpty) {
        _lastConversationNotice = _noticeFor(remote);
        return null;
      }
      _conversationStarted.add(listing.id);
      if (remote.balance != null) _creditBalance = remote.balance!;
      ProductAnalytics.instance.track(
        AnalyticsEvents.dealerConversationStarted,
        {
          'listing_id': listing.id,
          if (match.rooftopId != null) 'rooftop_id': match.rooftopId,
          if (templateId != null) 'template_id': templateId,
          'source': 'live',
        },
      );
      final Deal created;
      try {
        created = await addDeal(
          listing,
          spend: false,
          id: remote.dealId,
          serverThread: true,
        );
      } on StaleAccountException {
        return null;
      }
      if (!_accountStill(epoch)) return null;
      _conversationDealIds[listing.id] = created.id;
      return created;
    }
    if (!_conversationStarted.contains(listing.id) &&
        !spendConversationKey(listing.id)) {
      return null;
    }
    ProductAnalytics.instance.track(AnalyticsEvents.dealerConversationStarted, {
      'listing_id': listing.id,
      if (match.rooftopId != null) 'rooftop_id': match.rooftopId,
      if (templateId != null) 'template_id': templateId,
      'source': 'stub',
    });
    final Deal created;
    try {
      created = await addDeal(listing, spend: false);
    } on StaleAccountException {
      return null;
    }
    if (!_accountStill(epoch)) return null;
    _conversationDealIds[listing.id] = created.id;
    return created;
  }

  Future<bool> requestOtdNumber(Listing listing, {String? note}) async {
    if (_live) return false;
    ProductAnalytics.instance.track(AnalyticsEvents.otdNumberRequested, {
      'listing_id': listing.id,
      'free': true,
      'uses_key': false,
      'has_note': note != null && note.isNotEmpty,
      if (listing.vdpUrl != null) 'has_vdp_url': true,
    });
    final remote = await _keySpend.requestOtdNumber(listing, note: note);
    if (_refusesLocalKeySpend(remote)) {
      if (remote.ok) _otdRequested.add(listing.id);
      return remote.ok;
    }
    _otdRequested.add(listing.id);
    return true;
  }

  DealerConversationNotice _noticeFor(KeySpendResult remote) {
    final code = remote.errorCode;
    if (code == 'off_network') return DealerConversationNotice.offNetwork;
    if (code == 'no_credits' || remote.statusCode == 402) {
      return DealerConversationNotice.needsKey;
    }
    if (code == 'signed_out') return DealerConversationNotice.signedOut;
    if (code == 'unreachable' || remote.statusCode == 0) {
      return DealerConversationNotice.unreachable;
    }
    return DealerConversationNotice.failed;
  }

  /// In-network is not enough in live mode. A stub match and an unavailable
  /// match must not post a conversation or fall through to the local ledger.
  /// A verified `in_network` classification does not need a rooftop id.
  bool _mayStartConversation(RooftopMatch match) {
    if (!match.isInNetwork) return false;
    if (_live && match.source != RooftopMatchSource.live) return false;
    return true;
  }

  /// Seeded demo deals already carry the fair-price formula. Live must not
  /// keep that valuation on a deal it just attached to a real conversation.
  Deal _dropSyntheticMarket(Deal deal) {
    if (!_live || deal.marketContext == null) return deal;
    return Deal(
      id: deal.id,
      listingId: deal.listingId,
      letter: deal.letter,
      status: deal.status,
      listedAtStart: deal.listedAtStart,
      addedAt: deal.addedAt,
      firstContactAt: deal.firstContactAt,
      listing: deal.listing,
      offers: deal.offers,
      comms: deal.comms,
      events: deal.events,
      dealer: deal.dealer,
      officialOffer: deal.officialOffer,
      outcome: deal.outcome,
      acceptedOffer: deal.acceptedOffer,
      changedOffer: deal.changedOffer,
      tryOnceMoreUsed: deal.tryOnceMoreUsed,
      dealerTimelines: deal.dealerTimelines,
      serverThread: deal.serverThread,
    );
  }

  bool _refusesLocalKeySpend(KeySpendResult remote) {
    return remote.source == KeySpendSource.live ||
        remote.source == KeySpendSource.blocked;
  }

  /// Refund 1 credit for a deal. Returns true if successful.
  bool refundCredit(String dealId, CreditReason reason) {
    assert(
      reason == CreditReason.refundNoResponse ||
          reason == CreditReason.refundNoLongerListed ||
          reason == CreditReason.refundDealerDecline ||
          reason == CreditReason.refundEarlyRemoval,
      'Invalid refund reason: $reason',
    );

    final entry = CreditLedgerEntry(
      id: 'ledger_${DateTime.now().millisecondsSinceEpoch}',
      userId: _currentUser?.id ?? 'user_demo_001',
      delta: 1,
      reason: reason,
      createdAt: DateTime.now(),
      dealId: dealId,
    );
    _creditLedger.add(entry);

    _creditBalance = _creditBalance.copyWith(
      balance: _creditBalance.balance + 1,
      totalRefunded: _creditBalance.totalRefunded + 1,
    );
    _reportBalance(reason.name, 1);

    return true;
  }

  /// Record a store purchase. Server balance wins when the credits route exists.
  /// Returns null when live mode cannot confirm the grant. Demo mode still
  /// records a local balance when that route is absent. A sign-out or account
  /// switch before the grant returns leaves the current balance alone.
  Future<PurchaseSuccess?> _recordPurchase(
    PurchaseSuccess result,
    _AccountEpoch epoch,
  ) async {
    if (!_billingStill(epoch)) return null;
    final transactionId = result.transactionId.trim();
    if (transactionId.isEmpty) return null;
    if (_hasTransaction(transactionId)) {
      return PurchaseSuccess(
        packType: result.packType,
        creditsAdded: 0,
        transactionId: transactionId,
      );
    }

    final before = _creditBalance.balance;
    final remote = await _readCredits(
      () => _credits.grantPurchase(
        productId: result.packType.productId,
        transactionId: transactionId,
      ),
      epoch,
    );
    if (!_billingStill(epoch)) return null;
    if (remote != null) {
      final added = remote.balance - before;
      _rememberTransaction(
        transactionId,
        added < 0 ? 0 : added,
        result.packType,
      );
      _creditBalance = remote;
      _balanceKnown = true;
      _reportBalance('purchase', added);
      return PurchaseSuccess(
        packType: result.packType,
        creditsAdded: added < 0 ? 0 : added,
        transactionId: transactionId,
      );
    }
    if (_live) return null;
    if (!_billingStill(epoch)) return null;
    _addCredits(
      result.creditsAdded,
      CreditReason.purchase,
      packType: result.packType,
      rcEventId: transactionId,
    );
    return result;
  }

  bool _hasTransaction(String transactionId) {
    return _creditLedger.any((entry) => entry.rcEventId == transactionId);
  }

  void _rememberTransaction(
    String transactionId,
    int credits,
    CarPackType packType,
  ) {
    if (_hasTransaction(transactionId)) return;
    _creditLedger.add(
      CreditLedgerEntry(
        id: 'ledger_$transactionId',
        userId: _currentUser?.id ?? 'user_demo_001',
        delta: credits,
        reason: CreditReason.purchase,
        createdAt: DateTime.now(),
        packType: packType,
        rcEventId: transactionId,
      ),
    );
  }

  /// Add credits (from purchase).
  void _addCredits(
    int credits,
    CreditReason reason, {
    CarPackType? packType,
    String? rcEventId,
  }) {
    if (rcEventId != null && _hasTransaction(rcEventId)) return;
    final entry = CreditLedgerEntry(
      id: 'ledger_${rcEventId ?? DateTime.now().millisecondsSinceEpoch}',
      userId: _currentUser?.id ?? 'user_demo_001',
      delta: credits,
      reason: reason,
      createdAt: DateTime.now(),
      packType: packType,
      rcEventId: rcEventId,
    );
    _creditLedger.add(entry);

    _creditBalance = _creditBalance.copyWith(
      balance: _creditBalance.balance + credits,
      totalPurchased: _creditBalance.totalPurchased + credits,
    );
    _balanceKnown = true;
    _reportBalance(reason.name, credits);
  }

  void _reportBalance(String reason, int delta) {
    ProductAnalytics.instance.track(AnalyticsEvents.packBalanceChanged, {
      'reason': reason,
      'delta': delta,
      'balance': _creditBalance.balance,
    });
  }

  /// Conversation keys are not returned on cancel. Only 7-day no-reply or sold.
  bool canGetEarlyRemovalRefund(Deal deal) => false;

  /// Get available pack offerings.
  Future<List<CarPackOffering>?> getPackOfferings() async {
    await _purchaseService.initialize();
    return _purchaseService.getOfferings();
  }

  /// Restore purchases, then sync credits from the backend when that route exists.
  ///
  /// A live balance increase is the server balance minus the balance already
  /// loaded for this same account. When that before-value was not loaded, the
  /// result confirms the server balance and does not say zero keys were added.
  Future<RestoreResult> restorePurchases() async {
    final epoch = _captureAccount();
    ProductAnalytics.instance.track(AnalyticsEvents.purchasesRestoreStarted);
    await _purchaseService.initialize();
    final storeResult = await _purchaseService.restorePurchases();
    if (!_billingStill(epoch)) return const RestoreNoPurchases();
    if (storeResult is RestoreError) {
      _trackRestore(storeResult);
      return storeResult;
    }

    final transactions = switch (storeResult) {
      RestoreSuccess(:final transactions) => transactions,
      _ => const <RestoredTransaction>[],
    };
    final remote = await _readCredits(
      () => _credits.restorePurchases(
        transactionIds: [
          for (final transaction in transactions) transaction.transactionId,
        ],
      ),
      epoch,
    );
    if (!_billingStill(epoch)) return const RestoreNoPurchases();
    if (remote != null) {
      for (final transaction in transactions) {
        final transactionId = transaction.transactionId.trim();
        if (transactionId.isEmpty) continue;
        _rememberTransaction(
          transactionId,
          transaction.packType.cars,
          transaction.packType,
        );
      }
      final reported = _restoreFromServerBalance(remote, transactions);
      _trackRestore(reported);
      return reported;
    }

    if (!_billingStill(epoch)) return const RestoreNoPurchases();
    if (_live) {
      final error = RestoreError(
        message: _creditNotice ?? 'Purchases were not restored. The credits service did not confirm them.',
      );
      _trackRestore(error);
      return error;
    }
    if (transactions.isEmpty) {
      const empty = RestoreNoPurchases();
      _trackRestore(empty);
      return empty;
    }

    var added = 0;
    for (final transaction in transactions) {
      final before = _creditBalance.balance;
      _addCredits(
        transaction.packType.cars,
        CreditReason.purchase,
        packType: transaction.packType,
        rcEventId: transaction.transactionId,
      );
      added += _creditBalance.balance - before;
    }
    final demo = RestoreSuccess(
      creditsRestored: added,
      transactions: transactions,
    );
    _trackRestore(demo);
    return demo;
  }

  /// Applies a server restore balance for the account that started the call.
  /// The caller has already checked that account.
  RestoreResult _restoreFromServerBalance(
    CarCreditBalance remote,
    List<RestoredTransaction> transactions,
  ) {
    final known = _balanceKnown && _creditNotice == null;
    final before = _creditBalance.balance;
    _creditBalance = remote;
    _creditNotice = null;
    _balanceKnown = true;
    if (transactions.isEmpty) return const RestoreNoPurchases();
    if (!known) {
      return RestoreSuccess(
        creditsRestored: 0,
        transactions: transactions,
        countKnown: false,
      );
    }
    final added = remote.balance - before;
    if (added < 0) {
      return RestoreSuccess(
        creditsRestored: 0,
        transactions: transactions,
        countKnown: false,
      );
    }
    return RestoreSuccess(creditsRestored: added, transactions: transactions);
  }

  void _trackRestore(RestoreResult result) {
    final label = switch (result) {
      RestoreSuccess(:final creditsRestored, :final countKnown)
          when countKnown && creditsRestored > 0 =>
        'success',
      RestoreSuccess(:final countKnown) when !countKnown => 'confirmed',
      RestoreSuccess() => 'empty',
      RestoreNoPurchases() => 'empty',
      RestoreError() => 'error',
    };
    final payload = <String, Object>{'result': label};
    if (result case RestoreSuccess(:final creditsRestored, :final countKnown)
        when countKnown) {
      payload['credits'] = creditsRestored;
    }
    ProductAnalytics.instance.track(AnalyticsEvents.purchasesRestored, payload);
  }

  // ============== LISTINGS ==============

  Future<List<Listing>> searchListings({
    String? query,
    int? maxPrice,
    List<String>? bodyTypes,
    int? radius,
    int limit = 10,
    SearchFilters? filters,
  }) async {
    if (filters == null &&
        maxPrice == null &&
        (bodyTypes == null || bodyTypes.isEmpty) &&
        radius == null) {
      return _delay(_demoListings);
    }

    final effective =
        filters ??
        SearchFilters(
          priceMax: maxPrice,
          bodyTypes: bodyTypes ?? const [],
          radiusMi: radius,
        );
    final matches = _demoListings
        .where((listing) => _listingMatches(listing, effective))
        .take(limit)
        .toList();
    return _delay(matches);
  }

  bool _listingMatches(Listing listing, SearchFilters filters) {
    bool includes(List<String> values, String? candidate) {
      if (values.isEmpty) return true;
      final value = candidate?.toLowerCase() ?? '';
      return values.any((item) => item.toLowerCase() == value);
    }

    if (!includes(filters.makes, listing.build.make)) return false;
    if (!includes(filters.models, listing.build.model)) return false;
    if (!includes(filters.bodyTypes, listing.build.bodyType)) return false;
    if (!includes(filters.fuel, listing.build.powertrainType)) return false;
    if (filters.priceMax != null && (listing.price ?? 0) > filters.priceMax!) {
      return false;
    }
    if (filters.milesMax != null && (listing.miles ?? 0) > filters.milesMax!) {
      return false;
    }
    if (filters.yearMin != null && listing.build.year < filters.yearMin!) {
      return false;
    }
    if (filters.yearMax != null && listing.build.year > filters.yearMax!) {
      return false;
    }
    if (filters.radiusMi != null &&
        listing.dist != null &&
        listing.dist! > filters.radiusMi!) {
      return false;
    }
    return true;
  }

  Future<Listing> getListingById(String id) async {
    for (final listing in [..._demoListings, ..._retiredListings]) {
      if (listing.id == id) return _delay(listing);
    }
    throw StateError('Listing $id not found');
  }

  Future<MarketContext> getMarketContext(Listing listing) async {
    if (_live) {
      throw StateError('Market intel is unavailable.');
    }
    // Mock market context with consistent math per audit
    // Fair price MUST be between low and high
    final isNew = listing.isNew;

    final price = listing.price ?? 0;
    if (isNew) {
      final msrp = listing.msrp ?? price + 2000;
      final discount = msrp - price;
      return _delay(
        MarketContext(
          fairVehiclePrice: price,
          fairOtd: price + 3500, // +fees/tax estimate
          lowPrice: price - 1500,
          medianPrice: price + 500,
          highPrice: msrp + 1000,
          comparablesCount: 8,
          daysListedMedian: 25,
          isNewCar: true,
          msrp: msrp,
          msrpDiscount: discount,
        ),
      );
    }

    // Used car: ensure fairVehiclePrice is between low and high
    // Using consistent percentiles (p25/p50/p75)
    final lowPrice = (price * 0.92).round(); // p25
    final medianPrice = (price * 1.02).round(); // p50
    final highPrice = (price * 1.12).round(); // p75
    final fairVehicle = (price * 1.03).round(); // MC Price between p50-p75

    return _delay(
      MarketContext(
        fairVehiclePrice: fairVehicle,
        fairOtd: fairVehicle + 3500, // +fees/tax estimate
        lowPrice: lowPrice,
        medianPrice: medianPrice,
        highPrice: highPrice,
        comparablesCount: 14,
        daysListedMedian: 38,
        priceDrops: 2,
        isNewCar: false,
      ),
    );
  }

  // ============== SAVED CARS (v1.8) ==============

  /// Saved cars list - stores only Drevvy's own data, no MarketCheck listing data.
  /// Per spec §11.2: price changes must come from live data, not stored prices.
  List<SavedCar> _savedCars = [];
  bool _savedCarsInitialized = false;

  /// Last live saved-cars failure. Null after a successful read.
  String? _savedCarsError;
  String? get savedCarsError => _savedCarsError;

  final Map<String, Listing> _savedListings = {};

  /// Listing shell returned with a saved car. Null in demo, where the catalog
  /// lookup is used instead.
  Listing? listingForSavedCar(String listingId) => _savedListings[listingId];

  /// Get all saved cars for the current user.
  Future<List<SavedCar>> getSavedCars() async {
    if (_live) return _loadLiveSavedCars();
    if (!_savedCarsInitialized) {
      _savedCars = _demoSavedCars;
      _savedCarsInitialized = true;
    }
    await _delay(null);
    return List.unmodifiable(_savedCars);
  }

  Future<List<SavedCar>> _loadLiveSavedCars() async {
    final epoch = _captureAccount();
    try {
      final records = await _savedCarsEndpoint.list();
      if (!_accountStill(epoch)) return List.unmodifiable(_savedCars);
      _replaceSavedRecords(records);
      _savedCarsError = null;
      _savedCarsInitialized = true;
      return List.unmodifiable(_savedCars);
    } on SavedCarsException catch (error) {
      if (!_accountStill(epoch)) return List.unmodifiable(_savedCars);
      _savedCarsError = error.message;
      rethrow;
    }
  }

  void _replaceSavedRecords(List<SavedCarRecord> records) {
    _savedCars = [for (final record in records) record.car];
    _savedListings
      ..clear()
      ..addEntries(
        records
            .where((record) => record.listing != null)
            .map((record) => MapEntry(record.car.listingId, record.listing!)),
      );
  }

  /// Check if a listing is saved.
  bool isListingSaved(String listingId) {
    return _savedCars.any((sc) => sc.listingId == listingId);
  }

  /// Check if a listing is already in Deals.
  bool isListingInDeals(String listingId) {
    _ensureDealsLoaded();
    return _deals.any((d) => d.listingId == listingId);
  }

  /// Save a car (heart tap). No credit spent, no dealer contact.
  Future<SavedCar> saveCar(Listing listing, {String source = 'unknown'}) async {
    if (_live) {
      final epoch = _captureAccount();
      final record = await _savedCarsEndpoint.save(
        listingId: listing.id,
        vin: listing.vin,
      );
      if (!_accountStill(epoch)) throw const StaleAccountException();
      _savedCars = [
        for (final car in _savedCars)
          if (car.listingId != record.car.listingId) car,
        record.car,
      ];
      if (record.listing != null) {
        _savedListings[record.car.listingId] = record.listing!;
      }
      _savedCarsError = null;
      _bumpLists();
      ProductAnalytics.instance.track(AnalyticsEvents.carSaved, {
        'listing_id': listing.id,
        'inventory_type': listing.inventoryType,
        'source': source,
      });
      return record.car;
    }
    final savedCar = SavedCar(
      id: 'saved_${DateTime.now().millisecondsSinceEpoch}',
      userId: _currentUser?.id ?? 'user_demo_001',
      listingId: listing.id,
      vin: listing.vin,
      savedAt: DateTime.now(),
      savedPrice: listing.price,
      status: SavedCarStatus.active,
    );
    _savedCars = [..._savedCars, savedCar];
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.carSaved, {
      'listing_id': listing.id,
      'inventory_type': listing.inventoryType,
      'source': source,
    });
    return _delay(savedCar);
  }

  /// Remove a saved car (unsave / swipe to remove).
  Future<void> removeSavedCar(
    String savedCarId, {
    String source = 'saved',
  }) async {
    final listingId = _savedCars
        .where((car) => car.id == savedCarId)
        .map((car) => car.listingId)
        .firstOrNull;
    final epoch = _captureAccount();
    if (_live) {
      if (listingId == null) {
        throw const SavedCarsException('Saved car not found.');
      }
      await _savedCarsEndpoint.delete(listingId);
      if (!_accountStill(epoch)) throw const StaleAccountException();
      _savedListings.remove(listingId);
    }
    if (!_accountStill(epoch)) throw const StaleAccountException();
    _savedCars = _savedCars.where((sc) => sc.id != savedCarId).toList();
    _bumpLists();
    if (listingId != null) {
      ProductAnalytics.instance.track(AnalyticsEvents.carUnsaved, {
        'listing_id': listingId,
        'source': source,
      });
    }
    return _delay(null);
  }

  /// Remove saved car by listing ID.
  Future<void> unsaveByListingId(
    String listingId, {
    String source = 'unknown',
  }) async {
    final epoch = _captureAccount();
    if (_live) {
      await _savedCarsEndpoint.delete(listingId);
      if (!_accountStill(epoch)) throw const StaleAccountException();
      _savedListings.remove(listingId);
    }
    if (!_accountStill(epoch)) throw const StaleAccountException();
    _savedCars = _savedCars.where((sc) => sc.listingId != listingId).toList();
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.carUnsaved, {
      'listing_id': listingId,
      'source': source,
    });
    return _delay(null);
  }

  /// Get saved car by listing ID.
  SavedCar? getSavedCarByListingId(String listingId) {
    try {
      return _savedCars.firstWhere((sc) => sc.listingId == listingId);
    } catch (_) {
      return null;
    }
  }

  /// Move saved car to Deals (unlock my price flow).
  /// The car stays in Saved until this runs, then it leaves Saved.
  /// A car already in Deals is not charged again.
  Future<Deal?> moveToDeals(String savedCarId) async {
    await getSavedCars();
    final savedCar = _savedCars.firstWhere((sc) => sc.id == savedCarId);
    final listing = await getListingById(savedCar.listingId);
    _ensureDealsLoaded();

    if (isListingInDeals(listing.id)) {
      _savedCars = _savedCars
          .where((sc) => sc.listingId != listing.id)
          .toList();
      _bumpLists();
      final existing = _deals.firstWhere(
        (deal) => deal.listingId == listing.id,
      );
      return _delay(existing);
    }

    if (!_creditBalance.canUnlock) return null;
    return addDeal(listing);
  }

  /// Demo saved cars. These listings are not already in Deals.
  List<SavedCar> get _demoSavedCars => [
    SavedCar(
      id: 'saved_001',
      userId: 'user_demo_001',
      listingId: 'listing_008',
      vin: '19XFC2F59NE123456',
      savedAt: DateTime.now().subtract(const Duration(days: 5)),
      savedPrice: 23490,
      status: SavedCarStatus.active,
    ),
    SavedCar(
      id: 'saved_002',
      userId: 'user_demo_001',
      listingId: 'listing_009',
      vin: '5XYP3DHC5NG123456',
      savedAt: DateTime.now().subtract(const Duration(days: 3)),
      savedPrice: 26880,
      status: SavedCarStatus.active,
    ),
    SavedCar(
      id: 'saved_003',
      userId: 'user_demo_001',
      listingId: 'listing_sold_010',
      vin: '4S4BTANC5M3123456',
      savedAt: DateTime.now().subtract(const Duration(days: 12)),
      savedPrice: 24800,
      status: SavedCarStatus.noLongerListed,
    ),
  ];

  // ============== DEALS ==============

  List<Deal> _deals = [];
  bool _dealsSeeded = false;

  void _ensureDealsLoaded() {
    if (_dealsSeeded) return;
    if (_live) {
      _deals = [];
      _dealsSeeded = true;
      return;
    }
    _deals = List<Deal>.from(_demoDealsList);
    _dealsSeeded = true;
  }

  Future<List<Deal>> getDeals() async {
    if (_loadsRemoteDeals) return _loadLiveDeals();
    final epoch = _captureAccount();
    _ensureDealsLoaded();
    await _delay(null);
    if (!_accountStill(epoch)) return List<Deal>.unmodifiable(_deals);
    return List<Deal>.unmodifiable(_deals);
  }

  Future<List<Deal>> _loadLiveDeals() async {
    final epoch = _captureAccount();
    try {
      final page = await _consumerDeals.list();
      if (!_accountStill(epoch)) return List<Deal>.unmodifiable(_deals);
      final remoteIds = page.deals.map((deal) => deal.id).toSet();
      final kept = [
        for (final deal in _deals)
          if (deal.serverThread && !remoteIds.contains(deal.id)) deal,
      ];
      _deals = [...page.deals, ...kept];
      _dealsSeeded = true;
      _dealsLoadError = null;
      if (page.balance != null) {
        _creditBalance = _creditBalance.copyWith(balance: page.balance);
        _balanceKnown = true;
        _creditNotice = null;
      }
      return List<Deal>.unmodifiable(_deals);
    } on ConsumerDealsException catch (error) {
      if (!_accountStill(epoch)) return List<Deal>.unmodifiable(_deals);
      _dealsLoadError = error.message;
      return List<Deal>.unmodifiable(_deals);
    }
  }

  /// Loads the server thread for a deal the API created.
  /// Demo and local deals return the in-memory lines.
  Future<DealThreadRefresh> refreshDealThread(String dealId) async {
    if (!_isServerThread(dealId)) {
      return DealThreadRefresh(messages: dealThread(dealId));
    }
    try {
      final messages = await _consumerDeals.readThread(dealId);
      _dealThreads[dealId] = messages;
      return DealThreadRefresh(messages: dealThread(dealId));
    } on ConsumerDealsException catch (error) {
      return DealThreadRefresh(
        messages: dealThread(dealId),
        error: error.message,
      );
    }
  }

  /// Posts one shopper line. Server threads send `{body}` only.
  /// Returns plain copy when the send fails, or null when it lands.
  Future<String?> sendDealThreadMessage(String dealId, String body) async {
    final trimmed = body.trim();
    if (trimmed.isEmpty) return null;
    if (!_isServerThread(dealId)) {
      rememberDealMessage(dealId, author: 'shopper', body: trimmed);
      return null;
    }
    try {
      final messages = await _consumerDeals.postMessage(dealId, trimmed);
      _dealThreads[dealId] = messages;
      return null;
    } on ConsumerDealsException catch (error) {
      return error.message;
    }
  }

  bool _isServerThread(String dealId) {
    for (final deal in _deals) {
      if (deal.id == dealId) return deal.serverThread;
    }
    return false;
  }

  Future<Deal> getDealById(String id) async {
    final deals = await getDeals();
    return deals.firstWhere((d) => d.id == id, orElse: () => deals.first);
  }

  Future<Deal> addDeal(
    Listing listing, {
    bool spend = true,
    String? id,
    bool serverThread = false,
  }) async {
    final epoch = _captureAccount();
    _ensureDealsLoaded();
    if (!_accountStill(epoch)) throw const StaleAccountException();
    for (final deal in _deals) {
      if (deal.listingId == listing.id) {
        final renamed = id != null && id.isNotEmpty && deal.id != id
            ? deal.copyWith(id: id)
            : deal;
        final marked = serverThread
            ? renamed.copyWith(serverThread: true)
            : renamed;
        final next = _dropSyntheticMarket(marked);
        if (next.id != deal.id ||
            next.marketContext != deal.marketContext ||
            next.serverThread != deal.serverThread) {
          _deals = [
            for (final item in _deals)
              if (item.id == deal.id) next else item,
          ];
        }
        _savedCars = _savedCars
            .where((car) => car.listingId != listing.id)
            .toList();
        _bumpLists();
        return _delay(next);
      }
    }
    if (spend && !_creditBalance.canUnlock) {
      ProductAnalytics.instance.track(AnalyticsEvents.dealAddBlocked, {
        'listing_id': listing.id,
        'reason': 'no_credits',
      });
      throw StateError('No keys left');
    }

    final newDeal = Deal(
      id: id != null && id.isNotEmpty
          ? id
          : 'deal_${DateTime.now().millisecondsSinceEpoch}',
      listingId: listing.id,
      letter: _getNextLetter(),
      status: DealStatus.reachingOut,
      listedAtStart: listing.price ?? 0,
      addedAt: DateTime.now(),
      listing: listing,
      marketContext: _live ? null : await getMarketContext(listing),
      serverThread: serverThread,
    );
    if (!_accountStill(epoch)) throw const StaleAccountException();
    _deals = [..._deals, newDeal];
    _savedCars = _savedCars
        .where((car) => car.listingId != listing.id)
        .toList();

    if (spend) {
      spendConversationKey(listing.id, dealId: newDeal.id);
    }
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.dealAdded, {
      'deal_id': newDeal.id,
      'listing_id': listing.id,
    });

    return _delay(newDeal);
  }

  Future<void> removeDeal(String dealId) async {
    final epoch = _captureAccount();
    _ensureDealsLoaded();
    final deal = await getDealById(dealId);
    if (!_accountStill(epoch)) throw const StaleAccountException();
    final refunded = canGetEarlyRemovalRefund(deal);
    _deals = _deals.where((d) => d.id != dealId).toList();

    // Conversation keys are not returned on cancel. Only 7-day no-reply
    // (clock starts at confirmed delivery) or sold refunds apply.
    if (refunded) {
      refundCredit(dealId, CreditReason.refundEarlyRemoval);
    }
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.dealRemoved, {
      'deal_id': dealId,
      'refunded': refunded,
    });

    return _delay(null);
  }

  Future<Deal> acceptOffer(String dealId) async {
    final epoch = _captureAccount();
    _ensureDealsLoaded();
    final deal = await getDealById(dealId);
    if (!_accountStill(epoch)) throw const StaleAccountException();
    final updated = deal.copyWith(
      status: DealStatus.accepted,
      acceptedOffer: deal.latestOffer,
    );
    _deals = _deals.map((d) => d.id == dealId ? updated : d).toList();
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.dealAccepted, {
      'deal_id': dealId,
      'listing_id': updated.listingId,
    });
    return _delay(updated);
  }

  Future<Deal> keepGoing(String dealId) async {
    final epoch = _captureAccount();
    _ensureDealsLoaded();
    final deal = await getDealById(dealId);
    if (!_accountStill(epoch)) throw const StaleAccountException();
    final updated = deal.copyWith(status: DealStatus.findingBestPrice);
    _deals = _deals.map((d) => d.id == dealId ? updated : d).toList();
    _bumpLists();
    ProductAnalytics.instance.track(AnalyticsEvents.dealKeepGoing, {
      'deal_id': dealId,
    });
    return _delay(updated);
  }

  String _getNextLetter() {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    return letters[_deals.length % 26];
  }

  // ============== CHAT ==============

  ChatThread _chatThread = ChatThread(
    id: 'chat_main',
    mode: ChatMode.ask,
    createdAt: DateTime.now(),
  );

  List<ChatThread> _chatHistory = [];

  Future<ChatThread> getChatThread() async {
    return _delay(_chatThread);
  }

  /// Get chat history for the drawer (v1.6.1)
  /// Deal-scoped chats are excluded per spec §6.13
  Future<List<ChatThread>> getChatHistory() async {
    if (_live) return _delay(List.unmodifiable(_chatHistory));
    if (_chatHistory.isEmpty) {
      _chatHistory = _demoChatHistory;
    }
    return _delay(_chatHistory);
  }

  static final _demoChatHistory = [
    ChatThread(
      id: 'chat_001',
      mode: ChatMode.ask,
      title: 'RAV4 Hybrid under \$35k',
      createdAt: DateTime.now().subtract(const Duration(hours: 2)),
      updatedAt: DateTime.now().subtract(const Duration(hours: 2)),
      messages: [
        ChatMessage(
          id: 'msg_001',
          role: MessageRole.user,
          contentType: MessageContentType.text,
          text: 'What are the best RAV4 Hybrids under \$35k near me?',
          timestamp: DateTime.now().subtract(const Duration(hours: 2)),
        ),
      ],
    ),
    ChatThread(
      id: 'chat_002',
      mode: ChatMode.shop,
      title: 'SUV search',
      createdAt: DateTime.now().subtract(const Duration(days: 1)),
      updatedAt: DateTime.now().subtract(const Duration(days: 1)),
      sourcesCount: 24,
    ),
    ChatThread(
      id: 'chat_003',
      mode: ChatMode.ask,
      title: 'Honda CR-V vs Toyota RAV4',
      createdAt: DateTime.now().subtract(const Duration(days: 3)),
      updatedAt: DateTime.now().subtract(const Duration(days: 3)),
      messages: [
        ChatMessage(
          id: 'msg_003',
          role: MessageRole.user,
          contentType: MessageContentType.text,
          text: 'Should I get a Honda CR-V or Toyota RAV4 for my family?',
          timestamp: DateTime.now().subtract(const Duration(days: 3)),
        ),
      ],
    ),
    ChatThread(
      id: 'chat_004',
      mode: ChatMode.ask,
      title: 'Fair price for Mazda CX-50',
      createdAt: DateTime.now().subtract(const Duration(days: 8)),
      updatedAt: DateTime.now().subtract(const Duration(days: 8)),
      messages: [
        ChatMessage(
          id: 'msg_004',
          role: MessageRole.user,
          contentType: MessageContentType.text,
          text: 'Is \$29,950 fair for a 2024 Mazda CX-50 with 28k miles?',
          timestamp: DateTime.now().subtract(const Duration(days: 8)),
        ),
      ],
    ),
  ];

  /// The thread as it is now. In live mode the shopper's message is already
  /// in here as soon as [sendMessage] is called, before the answer arrives.
  ChatThread get currentChatThread => _chatThread;

  /// Server Ask conversation id. The server is stateless, so the app sends
  /// this back with each message in the same chat.
  String? get askConversationId => _askConversationId;

  late final AskEndpoint _ask;
  String? _askConversationId;

  void _resetLiveAsk() {
    _askConversationId = null;
    _chatThread = ChatThread(
      id: 'chat_${DateTime.now().microsecondsSinceEpoch}',
      mode: ChatMode.ask,
      createdAt: DateTime.now(),
    );
  }

  /// Starts a fresh Ask chat. Live mode also drops the server conversation id.
  /// Demo mode keeps its single sample thread.
  ChatThread startNewAskChat() {
    if (_live) _resetLiveAsk();
    return _chatThread;
  }

  /// Sends [text]. The shopper's message is added to the thread right away,
  /// before any await. Live mode then calls `POST /api/consumer/ask` and adds
  /// either the reply (with any matching cars) or a plain error with a retry.
  /// It never drops the message and never spends a key.
  Future<ChatThread> sendMessage(
    String text, {
    Set<String>? enabledMemoryIds,
    double? lat,
    double? lng,
    String? zip,
  }) async {
    final userMsg = ChatMessage(
      id: 'msg_${DateTime.now().microsecondsSinceEpoch}',
      role: MessageRole.user,
      contentType: MessageContentType.text,
      text: text,
      timestamp: DateTime.now(),
    );

    _chatThread = _chatThread.copyWith(
      messages: [..._chatThread.messages, userMsg],
    );

    if (_live) {
      return _answerLive(text, lat: lat, lng: lng, zip: zip);
    }

    // Simulate agent response
    await Future.delayed(const Duration(milliseconds: 1500));

    final memory = chatMemoryItems(enabledMemoryIds);
    final agentMsg = ChatMessage(
      id: 'msg_${DateTime.now().millisecondsSinceEpoch}_agent',
      role: MessageRole.agent,
      contentType: MessageContentType.text,
      text: _getDemoResponse(text, memory),
      timestamp: DateTime.now(),
      memoryItemIds: memory.map((item) => item.id).toList(),
    );

    _chatThread = _chatThread.copyWith(
      messages: [..._chatThread.messages, agentMsg],
      sourcesCount: 214,
    );

    return _chatThread;
  }

  /// Sends the last shopper message again after a retryable error.
  /// The error bubble is removed. The shopper's message is not added twice.
  Future<ChatThread> retryLastAsk({
    double? lat,
    double? lng,
    String? zip,
  }) async {
    if (!_live) return _chatThread;
    final messages = List<ChatMessage>.from(_chatThread.messages);
    if (messages.isEmpty ||
        messages.last.contentType != MessageContentType.error) {
      return _chatThread;
    }
    messages.removeLast();
    final lastUser = messages.lastWhere(
      (message) => message.isUser && (message.text ?? '').trim().isNotEmpty,
      orElse: () => const ChatMessage(
        id: '',
        role: MessageRole.user,
        contentType: MessageContentType.text,
      ),
    );
    _chatThread = _chatThread.copyWith(messages: messages);
    final text = lastUser.text;
    if (text == null || text.trim().isEmpty) return _chatThread;
    return _answerLive(text, lat: lat, lng: lng, zip: zip);
  }

  Future<ChatThread> _answerLive(
    String text, {
    double? lat,
    double? lng,
    String? zip,
  }) async {
    final generation = _accountGeneration;
    final threadId = _chatThread.id;
    ChatMessage answer;
    try {
      final result = await _askWithForbiddenRetry(
        text,
        lat: lat,
        lng: lng,
        zip: zip,
      );
      if (generation != _accountGeneration || threadId != _chatThread.id) {
        return _chatThread;
      }
      if (result.conversationId.isNotEmpty) {
        // Always keep the id from the latest 200, even if it changed.
        _askConversationId = result.conversationId;
      }
      answer = ChatMessage(
        id: 'msg_${DateTime.now().microsecondsSinceEpoch}_agent',
        role: MessageRole.agent,
        contentType: result.listings.isEmpty
            ? MessageContentType.text
            : MessageContentType.listings,
        text: result.reply,
        listings: result.listings.isEmpty ? null : result.listings,
        timestamp: DateTime.now(),
        searchFilters: result.filters.isEmpty
            ? null
            : Map<String, dynamic>.from(result.filters),
        resultTotal: result.total,
      );
    } on AskException catch (error) {
      if (generation != _accountGeneration || threadId != _chatThread.id) {
        return _chatThread;
      }
      answer = _askError(error.message, canRetry: error.canRetry);
    } on Exception {
      if (generation != _accountGeneration || threadId != _chatThread.id) {
        return _chatThread;
      }
      answer = _askError(AskCopy.network, canRetry: true);
    }
    _chatThread = _chatThread.copyWith(
      messages: [..._chatThread.messages, answer],
    );
    return _chatThread;
  }

  /// Calls Ask. A 403 `conversation_forbidden` means the stored id belongs
  /// to someone else. Clear it and retry the same message once with no id,
  /// which starts a new conversation (the server is stateless). A second
  /// failure shows the generic retry copy, not "Ask is for shoppers."
  Future<AskResult> _askWithForbiddenRetry(
    String text, {
    double? lat,
    double? lng,
    String? zip,
  }) async {
    try {
      return await _ask.ask(
        message: text,
        conversationId: _askConversationId,
        lat: lat,
        lng: lng,
        zip: zip,
      );
    } on AskException catch (error) {
      if (error.code != 'conversation_forbidden') rethrow;
      final hadId = (_askConversationId ?? '').trim().isNotEmpty;
      _askConversationId = null;
      if (!hadId) {
        throw AskException(
          code: error.code,
          message: AskCopy.network,
          status: error.status,
          canRetry: true,
        );
      }
      try {
        return await _ask.ask(message: text, lat: lat, lng: lng, zip: zip);
      } on AskException catch (retryError) {
        throw AskException(
          code: retryError.code,
          message: AskCopy.network,
          status: retryError.status,
          canRetry: true,
        );
      }
    }
  }

  ChatMessage _askError(String copy, {required bool canRetry}) => ChatMessage(
    id: 'msg_${DateTime.now().microsecondsSinceEpoch}_error',
    role: MessageRole.agent,
    contentType: MessageContentType.error,
    text: copy,
    timestamp: DateTime.now(),
    canRetry: canRetry,
  );

  /// Rewrites the latest answer so toggles in the memory sheet apply to this chat only.
  Future<ChatThread> applyChatMemory(Set<String> enabledIds) async {
    if (_live) return _chatThread;
    final messages = List<ChatMessage>.from(_chatThread.messages);
    final agentIndex = messages.lastIndexWhere((message) => message.isAgent);
    if (agentIndex < 0) return _chatThread;

    var userText = '';
    for (var index = agentIndex - 1; index >= 0; index--) {
      final message = messages[index];
      if (message.isUser && message.text != null) {
        userText = message.text!;
        break;
      }
    }

    final memory = chatMemoryItems(enabledIds);
    final current = messages[agentIndex];
    messages[agentIndex] = ChatMessage(
      id: current.id,
      chatId: current.chatId,
      role: current.role,
      contentType: current.contentType,
      text: _getDemoResponse(userText, memory),
      listings: current.listings,
      handoff: current.handoff,
      timestamp: DateTime.now(),
      memoryItemIds: memory.map((item) => item.id).toList(),
      searchFilters: current.searchFilters,
      resultTotal: current.resultTotal,
    );
    _chatThread = _chatThread.copyWith(messages: messages);
    return _chatThread;
  }

  Future<ChatThread> switchMode(ChatMode mode) async {
    _chatThread = _chatThread.copyWith(mode: mode);
    return _delay(_chatThread);
  }

  String _getDemoResponse(String input, [List<MemoryItem> memory = const []]) {
    final String answer;
    if (input.toLowerCase().contains('rav4')) {
      answer =
          'The Toyota RAV4 Hybrid is one of the most popular compact SUVs. '
          'Based on 214 listings nearby, the median price for a 2024 RAV4 Hybrid XLE '
          'is around \$34,600. With your budget, you have several good options within 50 miles.';
    } else {
      answer = 'I can help you find the right car. What features are most important to you?';
    }
    if (memory.isEmpty) return answer;

    final remembered = memory
        .map((item) => '${item.kind.label.toLowerCase()} ${item.displayValue}')
        .join(', ');
    final search = latestSearchTitle();
    final intro = search == null
        ? 'Using what you saved: $remembered.'
        : 'You searched $search. Using $remembered.';
    return '$intro $answer';
  }

  // ============== STATS ==============

  Future<DealStats> getDealStats() async {
    final deals = await getDeals();
    final balance = await getCreditBalance();

    int totalSavings = 0;
    int offersToReview = 0;

    for (final deal in deals) {
      if (deal.savings != null && deal.savings! > 0) {
        totalSavings += deal.savings!;
      }
      if (deal.status == DealStatus.offerReceived) {
        offersToReview++;
      }
    }

    // v1.7: Stats now use credit balance, not monthly usage
    return _delay(
      DealStats(
        underListedTotal: totalSavings,
        offersToReview: offersToReview,
        carsRemaining: balance.balance,
      ),
    );
  }

  // ============== DEMO DATA ==============

  static final _demoListings = [
    const Listing(
      id: 'listing_001',
      vin: '2T3P1RFV5RC123456',
      stockNo: 'T12345',
      price: 32995,
      miles: 18420,
      build: ListingBuild(
        year: 2024,
        make: 'Toyota',
        model: 'RAV4',
        trim: 'XLE',
        bodyType: 'SUV',
        drivetrain: 'AWD',
        powertrainType: 'Hybrid',
        engine: '2.5L 4-Cylinder',
        cityMpg: 41,
        highwayMpg: 38,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/rav4b.jpg']),
      carLocation: CarLocation(
        city: 'Springfield',
        state: 'IL',
        zip: '62701',
        latitude: 39.7817,
        longitude: -89.6501,
      ),
      dist: 12,
      domActive: 67,
      inventoryType: 'used',
      carfax1Owner: true,
      carfaxCleanTitle: true,
      extra: ListingExtra(
        highValueFeatures: [
          'Blind Spot Monitor',
          'Apple CarPlay',
          'Heated Seats',
          'Adaptive Cruise Control',
        ],
      ),
      colors: ListingColors(exteriorColor: 'Sage Gray', interiorColor: 'Black'),
      vdpUrl: 'https://springfieldtoyota.example/used/listing_001',
      rooftopMatch: RooftopMatch(
        matched: true,
        rooftopId: StubRooftopMatchEndpoint.demoRooftopId,
        vdpUrl: 'https://springfieldtoyota.example/used/listing_001',
        source: RooftopMatchSource.stub,
      ),
    ),
    const Listing(
      id: 'listing_002',
      vin: '2HKRW2H50NH123456',
      stockNo: 'H67890',
      price: 31490,
      miles: 22150,
      build: ListingBuild(
        year: 2024,
        make: 'Honda',
        model: 'CR-V',
        trim: 'EX-L',
        bodyType: 'SUV',
        drivetrain: 'AWD',
        powertrainType: 'Hybrid',
        engine: '2.0L 4-Cylinder',
        cityMpg: 40,
        highwayMpg: 34,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/crv.jpg']),
      dist: 8,
      domActive: 45,
      inventoryType: 'used',
      extra: ListingExtra(
        highValueFeatures: ['Leather Seats', 'Sunroof', 'Lane Keep Assist'],
      ),
      colors: ListingColors(
        exteriorColor: 'Crystal Black Pearl',
        interiorColor: 'Gray',
      ),
      vdpUrl: 'https://offnetworkhonda.example/used/listing_002',
    ),
    const Listing(
      id: 'listing_003',
      vin: '19XFL2H78NE123456',
      stockNo: 'C11111',
      price: 26780,
      miles: 15230,
      build: ListingBuild(
        year: 2024,
        make: 'Honda',
        model: 'Civic',
        trim: 'Sport',
        bodyType: 'Sedan',
        drivetrain: 'FWD',
        powertrainType: 'Gas',
        engine: '2.0L 4-Cylinder',
        cityMpg: 31,
        highwayMpg: 40,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/civic.jpg']),
      dist: 15,
      domActive: 30,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Rallye Red',
        interiorColor: 'Black',
      ),
    ),
    const Listing(
      id: 'listing_004',
      vin: 'JM3KFBCM5N0123456',
      stockNo: 'M22222',
      price: 29950,
      miles: 28900,
      build: ListingBuild(
        year: 2024,
        make: 'Mazda',
        model: 'CX-50',
        trim: 'Premium',
        bodyType: 'SUV',
        drivetrain: 'AWD',
        powertrainType: 'Gas',
        engine: '2.5L Turbo',
        cityMpg: 23,
        highwayMpg: 29,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/cx50.jpg']),
      dist: 22,
      domActive: 52,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Zircon Sand',
        interiorColor: 'Terracotta',
      ),
    ),
    const Listing(
      id: 'listing_005',
      vin: '5YJ3E1EA5NF123456',
      stockNo: 'E33333',
      price: 38900,
      miles: 12500,
      build: ListingBuild(
        year: 2024,
        make: 'Tesla',
        model: 'Model 3',
        trim: 'Long Range',
        bodyType: 'Sedan',
        drivetrain: 'AWD',
        powertrainType: 'Electric',
        cityMpg: 134, // MPGe
        highwayMpg: 126,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/model3.jpg']),
      dist: 18,
      domActive: 21,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Pearl White',
        interiorColor: 'Black',
      ),
    ),
    const Listing(
      id: 'listing_006',
      vin: 'KM8JBCA19NU123456',
      stockNo: 'K44444',
      price: 28450,
      miles: 19800,
      build: ListingBuild(
        year: 2024,
        make: 'Hyundai',
        model: 'Tucson',
        trim: 'SEL',
        bodyType: 'SUV',
        drivetrain: 'AWD',
        powertrainType: 'Hybrid',
        engine: '1.6L Turbo Hybrid',
        cityMpg: 38,
        highwayMpg: 38,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/tucson.jpg']),
      dist: 25,
      domActive: 38,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Amazon Gray',
        interiorColor: 'Black',
      ),
    ),
    // New car listing for screen 44
    const Listing(
      id: 'listing_007',
      vin: '5TFBY5F13NX123456',
      stockNo: 'N55555',
      price: 48990,
      msrp: 52500,
      miles: 0,
      build: ListingBuild(
        year: 2025,
        make: 'Toyota',
        model: 'Tacoma',
        trim: 'TRD Off-Road',
        bodyType: 'Truck',
        drivetrain: '4WD',
        powertrainType: 'Gas',
        engine: '2.4L Turbo',
        cityMpg: 20,
        highwayMpg: 24,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/tacoma.jpg']),
      dist: 15,
      domActive: 12,
      inventoryType: 'new',
      extra: ListingExtra(
        highValueFeatures: [
          'TRD Off-Road Package',
          'Multi-Terrain Select',
          'Panoramic View Monitor',
        ],
      ),
      colors: ListingColors(
        exteriorColor: 'Solar Octane',
        interiorColor: 'Black',
      ),
      vdpUrl: 'https://springfieldtoyota.example/new/listing_007',
      rooftopMatch: RooftopMatch(
        matched: true,
        rooftopId: StubRooftopMatchEndpoint.demoRooftopId,
        vdpUrl: 'https://springfieldtoyota.example/new/listing_007',
        source: RooftopMatchSource.stub,
      ),
    ),
    const Listing(
      id: 'listing_008',
      vin: '19XFC2F59NE123456',
      stockNo: 'H80808',
      price: 21990,
      miles: 41200,
      build: ListingBuild(
        year: 2022,
        make: 'Honda',
        model: 'Civic',
        trim: 'Sport',
        bodyType: 'Sedan',
        drivetrain: 'FWD',
        powertrainType: 'Gas',
        engine: '2.0L',
        cityMpg: 31,
        highwayMpg: 40,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/civic.jpg']),
      dist: 9,
      domActive: 18,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Sonic Gray',
        interiorColor: 'Black',
      ),
    ),
    const Listing(
      id: 'listing_009',
      vin: '5XYP3DHC5NG123456',
      stockNo: 'K90909',
      price: 26880,
      miles: 22140,
      build: ListingBuild(
        year: 2023,
        make: 'Kia',
        model: 'Sportage',
        trim: 'LX',
        bodyType: 'SUV',
        drivetrain: 'AWD',
        powertrainType: 'Gas',
        engine: '2.5L',
        cityMpg: 23,
        highwayMpg: 28,
        seatingCapacity: 5,
      ),
      media: ListingMedia(photoLinks: ['assets/images/tucson.jpg']),
      dist: 14,
      domActive: 27,
      inventoryType: 'used',
      colors: ListingColors(
        exteriorColor: 'Steel Gray',
        interiorColor: 'Black',
      ),
    ),
  ];

  /// Still resolvable for Saved, and kept out of Shop because the car is gone.
  static const _retiredListings = [
    Listing(
      id: 'listing_sold_010',
      vin: '4S4BTANC5M3123456',
      price: 24800,
      miles: 48600,
      build: ListingBuild(
        year: 2021,
        make: 'Subaru',
        model: 'Outback',
        trim: 'Premium',
        bodyType: 'SUV',
        drivetrain: 'AWD',
      ),
      media: ListingMedia(photoLinks: []),
      dist: 31,
    ),
  ];

  List<DealerTimeline> get _rav4Timelines => [
    DealerTimeline(
      letter: 'A',
      status: DealStatus.offerReceived,
      rounds: [
        DealerQuoteRound(
          id: 'tl_a_1',
          round: 1,
          receivedAt: DateTime.now().subtract(const Duration(days: 4)),
          otd: 36450,
          vehiclePrice: 32100,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 32100),
            OfferLine(key: 'Doc fee', amount: 499),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 2006),
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
        ),
        DealerQuoteRound(
          id: 'tl_a_2',
          round: 2,
          receivedAt: DateTime.now().subtract(const Duration(days: 2)),
          otd: 35120,
          vehiclePrice: 31200,
          lines: const [
            OfferLine(
              key: 'Vehicle price',
              amount: 31200,
              subLine: 'Down from \$32,100',
            ),
            OfferLine(key: 'Doc fee', amount: 499),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1950),
            OfferLine(key: 'Paint protection', amount: 895),
          ],
          removedFees: const [OfferLine(key: 'Nitrogen fill', amount: 199)],
        ),
        DealerQuoteRound(
          id: 'tl_a_3',
          round: 3,
          receivedAt: DateTime.now().subtract(const Duration(hours: 2)),
          otd: 33415,
          vehiclePrice: 30700,
          lines: const [
            OfferLine(
              key: 'Vehicle price',
              amount: 30700,
              subLine: 'Down from \$31,200',
            ),
            OfferLine(key: 'Doc fee', amount: 399, subLine: 'Down from \$499'),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1919),
          ],
          removedFees: const [
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
        ),
      ],
    ),
    DealerTimeline(
      letter: 'B',
      status: DealStatus.findingBestPrice,
      rounds: [
        DealerQuoteRound(
          id: 'tl_b_1',
          round: 1,
          receivedAt: DateTime.now().subtract(const Duration(days: 3)),
          otd: 36977,
          vehiclePrice: 32950,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 32950),
            OfferLine(key: 'Doc fee', amount: 599),
            OfferLine(key: 'Title & registration', amount: 275),
            OfferLine(key: 'Sales tax (6.25%)', amount: 2059),
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
        ),
        DealerQuoteRound(
          id: 'tl_b_2',
          round: 2,
          receivedAt: DateTime.now().subtract(const Duration(days: 1)),
          otd: 34880,
          vehiclePrice: 32100,
          lines: const [
            OfferLine(
              key: 'Vehicle price',
              amount: 32100,
              subLine: 'Down from \$32,950',
            ),
            OfferLine(key: 'Doc fee', amount: 499, subLine: 'Down from \$599'),
            OfferLine(key: 'Title & registration', amount: 275),
            OfferLine(key: 'Sales tax (6.25%)', amount: 2006),
          ],
          removedFees: const [
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
        ),
      ],
    ),
    const DealerTimeline(letter: 'C', status: DealStatus.noResponse),
  ];

  List<Deal> get _demoDealsList => [
    // Offer received - main demo deal
    Deal(
      id: 'deal_001',
      listingId: 'listing_001',
      letter: 'A',
      status: DealStatus.offerReceived,
      listedAtStart: 32995,
      addedAt: DateTime.now().subtract(const Duration(days: 6)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 6)),
      listing: _demoListings[0],
      marketContext: const MarketContext(
        fairVehiclePrice: 33900, // Must be between low and high
        fairOtd: 37400,
        lowPrice: 30400, // p25
        medianPrice: 34600, // p50
        highPrice: 38200, // p75
        comparablesCount: 14,
        daysListedMedian: 38,
        priceDrops: 2,
      ),
      offers: [
        Offer(
          id: 'offer_001_1',
          receivedAt: DateTime.now().subtract(const Duration(days: 4)),
          otd: 36450,
          vehiclePrice: 32100,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 32100),
            OfferLine(key: 'Doc fee', amount: 499),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 2006),
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
          validUntil: DateTime.now().add(const Duration(days: 3)),
        ),
        Offer(
          id: 'offer_001_2',
          receivedAt: DateTime.now().subtract(const Duration(days: 2)),
          otd: 35120,
          vehiclePrice: 31200,
          lines: const [
            OfferLine(
              key: 'Vehicle price',
              amount: 31200,
              subLine: 'Down from \$32,100',
            ),
            OfferLine(key: 'Doc fee', amount: 499),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1950),
            OfferLine(key: 'Paint protection', amount: 895),
          ],
          removedAddOns: const [OfferLine(key: 'Nitrogen fill', amount: 199)],
          validUntil: DateTime.now().add(const Duration(days: 5)),
        ),
        Offer(
          id: 'offer_001_3',
          receivedAt: DateTime.now().subtract(const Duration(hours: 2)),
          otd: 33415,
          vehiclePrice: 30700,
          lines: const [
            OfferLine(
              key: 'Vehicle price',
              amount: 30700,
              subLine: 'Down from \$31,200',
            ),
            OfferLine(key: 'Doc fee', amount: 399, subLine: 'Down from \$499'),
            OfferLine(key: 'Title & registration', amount: 250),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1919),
          ],
          removedAddOns: const [
            OfferLine(key: 'Paint protection', amount: 895),
            OfferLine(key: 'Nitrogen fill', amount: 199),
          ],
          validUntil: DateTime.now().add(const Duration(days: 7)),
        ),
      ],
      comms: const DealComms(emails: 7, texts: 4, calls: 0),
      events: [
        DealEvent(
          id: 'evt_001_1',
          timestamp: DateTime.now().subtract(const Duration(days: 6)),
          heading: 'Drevvy started working on this deal',
          detail: 'Reached out to Dealer A by email',
        ),
        DealEvent(
          id: 'evt_001_2',
          timestamp: DateTime.now().subtract(const Duration(days: 5)),
          heading: 'Dealer A replied',
          detail: 'Sent an initial quote',
        ),
        DealEvent(
          id: 'evt_001_3',
          timestamp: DateTime.now().subtract(const Duration(days: 4)),
          heading: 'First offer received',
          detail: '\$36,450 out the door',
        ),
        DealEvent(
          id: 'evt_001_4',
          timestamp: DateTime.now().subtract(const Duration(days: 2)),
          heading: 'Improved offer received',
          detail: '\$35,120 out the door · removed nitrogen fill',
        ),
        DealEvent(
          id: 'evt_001_5',
          timestamp: DateTime.now().subtract(const Duration(hours: 2)),
          heading: 'New offer received',
          detail: '\$33,415 out the door · \$2,295 under listed',
          isLatest: true,
        ),
      ],
      dealerTimelines: _rav4Timelines,
    ),

    // Finding best price
    Deal(
      id: 'deal_002',
      listingId: 'listing_002',
      letter: 'B',
      status: DealStatus.findingBestPrice,
      listedAtStart: 31490,
      addedAt: DateTime.now().subtract(const Duration(days: 3)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 3)),
      listing: _demoListings[1],
      marketContext: const MarketContext(
        fairVehiclePrice: 32000,
        fairOtd: 35500,
        lowPrice: 29500,
        medianPrice: 32200,
        highPrice: 35000,
        comparablesCount: 11,
        daysListedMedian: 42,
      ),
      offers: [
        Offer(
          id: 'offer_002_1',
          receivedAt: DateTime.now().subtract(const Duration(days: 1)),
          otd: 34890,
          vehiclePrice: 30990,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 30990),
            OfferLine(key: 'Doc fee', amount: 599),
            OfferLine(key: 'Title & registration', amount: 275),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1937),
          ],
          validUntil: DateTime.now().add(const Duration(days: 5)),
        ),
      ],
      comms: const DealComms(emails: 4, texts: 2, calls: 0),
      dealerTimelines: [
        DealerTimeline(
          letter: 'A',
          status: DealStatus.findingBestPrice,
          rounds: [
            DealerQuoteRound(
              id: 'tl_002_a',
              round: 1,
              receivedAt: DateTime.now().subtract(const Duration(days: 1)),
              otd: 34890,
              vehiclePrice: 30990,
              lines: const [
                OfferLine(key: 'Vehicle price', amount: 30990),
                OfferLine(key: 'Doc fee', amount: 599),
                OfferLine(key: 'Title & registration', amount: 275),
                OfferLine(key: 'Sales tax (6.25%)', amount: 1937),
              ],
            ),
          ],
        ),
        const DealerTimeline(letter: 'B', status: DealStatus.reachingOut),
      ],
    ),

    // Reaching out (new, with undo window)
    Deal(
      id: 'deal_003',
      listingId: 'listing_003',
      letter: 'C',
      status: DealStatus.reachingOut,
      listedAtStart: 26780,
      addedAt: DateTime.now().subtract(const Duration(minutes: 5)),
      listing: _demoListings[2],
      comms: const DealComms(emails: 0, texts: 0, calls: 0),
    ),

    // Official offer received (dealer revealed)
    Deal(
      id: 'deal_004',
      listingId: 'listing_004',
      letter: 'D',
      status: DealStatus.officialOfferReceived,
      listedAtStart: 29950,
      addedAt: DateTime.now().subtract(const Duration(days: 10)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 10)),
      listing: _demoListings[3],
      marketContext: const MarketContext(
        fairVehiclePrice: 30500,
        fairOtd: 34000,
        lowPrice: 28000,
        medianPrice: 30800,
        highPrice: 33500,
        comparablesCount: 9,
        daysListedMedian: 35,
      ),
      offers: [
        Offer(
          id: 'offer_004_1',
          receivedAt: DateTime.now().subtract(const Duration(days: 5)),
          otd: 32450,
          vehiclePrice: 28900,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 28900),
            OfferLine(key: 'Doc fee', amount: 399),
            OfferLine(key: 'Title & registration', amount: 245),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1806),
          ],
          validUntil: DateTime.now().add(const Duration(days: 7)),
        ),
      ],
      comms: const DealComms(emails: 8, texts: 5, calls: 1),
      dealer: const RevealedDealer(
        name: 'Metro Mazda',
        address: '2150 Shoreline Ave',
        city: 'Springfield',
        state: 'IL',
        zip: '62701',
        latitude: 39.7817,
        longitude: -89.6501,
        distance: 22,
        rep: DealerRep(
          name: 'Jordan Ellis',
          role: 'Internet Sales Manager',
          phone: '(555) 014-2290',
          email: 'jordan.ellis@example.com',
        ),
      ),
      officialOffer: OfficialOffer(
        id: 'official_004',
        receivedAt: DateTime.now().subtract(const Duration(days: 1)),
        otd: 32450,
        vehiclePrice: 28900,
        lines: const [
          OfferLine(key: 'Vehicle price', amount: 28900),
          OfferLine(key: 'Doc fee', amount: 399),
          OfferLine(key: 'Title & registration', amount: 245),
          OfferLine(key: 'Sales tax (6.25%)', amount: 1806),
        ],
        validUntil: DateTime.now().add(const Duration(days: 7)),
        vin: 'JM3KFBCM5N0123456',
        fromEmail: 'sales@metrohyundai.example.com',
        forwardedAt: DateTime.now().subtract(const Duration(hours: 23)),
      ),
    ),

    // No longer listed (likely sold)
    Deal(
      id: 'deal_005',
      listingId: 'listing_broken',
      letter: 'E',
      status: DealStatus.noLongerListed,
      listedAtStart: 27500,
      addedAt: DateTime.now().subtract(const Duration(days: 8)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 8)),
      listing: const Listing(
        id: 'listing_broken',
        vin: '4S4BSANC8N3123456',
        price: 27500,
        miles: 35200,
        build: ListingBuild(
          year: 2023,
          make: 'Subaru',
          model: 'Outback',
          trim: 'Premium',
          bodyType: 'SUV',
          drivetrain: 'AWD',
        ),
        media: ListingMedia(photoLinks: []),
      ),
      comms: const DealComms(emails: 3, texts: 1, calls: 0),
    ),

    // No response
    Deal(
      id: 'deal_006',
      listingId: 'listing_006',
      letter: 'F',
      status: DealStatus.noResponse,
      listedAtStart: 28450,
      addedAt: DateTime.now().subtract(const Duration(days: 7)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 7)),
      listing: _demoListings[5],
      comms: const DealComms(emails: 5, texts: 3, calls: 2),
    ),

    // v1.6: Watching for drops
    Deal(
      id: 'deal_007',
      listingId: 'listing_005',
      letter: 'G',
      status: DealStatus.watchingForDrops,
      listedAtStart: 38900,
      addedAt: DateTime.now().subtract(const Duration(days: 4)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 4)),
      listing: _demoListings[4],
      marketContext: const MarketContext(
        fairVehiclePrice: 37500,
        fairOtd: 41000,
        lowPrice: 35000,
        medianPrice: 38000,
        highPrice: 42000,
        comparablesCount: 6,
        daysListedMedian: 28,
      ),
      comms: const DealComms(emails: 3, texts: 1, calls: 0),
    ),

    // v1.6: Changed after accepted
    Deal(
      id: 'deal_008',
      listingId: 'listing_002',
      letter: 'H',
      status: DealStatus.changedAfterAccepted,
      listedAtStart: 31490,
      addedAt: DateTime.now().subtract(const Duration(days: 5)),
      firstContactAt: DateTime.now().subtract(const Duration(days: 5)),
      listing: _demoListings[1],
      marketContext: const MarketContext(
        fairVehiclePrice: 32000,
        fairOtd: 35500,
        lowPrice: 29500,
        medianPrice: 32200,
        highPrice: 35000,
        comparablesCount: 11,
        daysListedMedian: 42,
      ),
      offers: [
        Offer(
          id: 'offer_008_1',
          receivedAt: DateTime.now().subtract(const Duration(days: 3)),
          otd: 34200,
          vehiclePrice: 30500,
          lines: const [
            OfferLine(key: 'Vehicle price', amount: 30500),
            OfferLine(key: 'Doc fee', amount: 399),
            OfferLine(key: 'Title & registration', amount: 275),
            OfferLine(key: 'Sales tax (6.25%)', amount: 1906),
          ],
        ),
      ],
      acceptedOffer: Offer(
        id: 'offer_008_1',
        receivedAt: DateTime.now().subtract(const Duration(days: 3)),
        otd: 34200,
        vehiclePrice: 30500,
        lines: const [
          OfferLine(key: 'Vehicle price', amount: 30500),
          OfferLine(key: 'Doc fee', amount: 399),
          OfferLine(key: 'Title & registration', amount: 275),
          OfferLine(key: 'Sales tax (6.25%)', amount: 1906),
        ],
      ),
      changedOffer: Offer(
        id: 'offer_008_2',
        receivedAt: DateTime.now().subtract(const Duration(hours: 6)),
        otd: 35400,
        vehiclePrice: 31200,
        lines: const [
          OfferLine(key: 'Vehicle price', amount: 31200),
          OfferLine(key: 'Doc fee', amount: 499),
          OfferLine(key: 'Title & registration', amount: 275),
          OfferLine(key: 'Sales tax (6.25%)', amount: 1950),
          OfferLine(key: 'Market adjustment', amount: 500),
        ],
      ),
      comms: const DealComms(emails: 6, texts: 3, calls: 1),
    ),
  ];

  /// Instance methods so a signed-in screen can ignore a late profile.
  /// The demo data still lives on [DemoRepositorySearchProfile].
  Future<SearchProfile> getSearchProfile() async {
    await Future.delayed(const Duration(milliseconds: 300));
    return DemoRepositorySearchProfile.storedProfile;
  }

  Future<List<StarterCard>> getStarters() async {
    await Future.delayed(const Duration(milliseconds: 300));
    return DemoRepositorySearchProfile.storedStarters();
  }
}

class DealStats {
  const DealStats({
    required this.underListedTotal,
    required this.offersToReview,
    required this.carsRemaining,
  });

  final int underListedTotal;
  final int offersToReview;

  /// Keys remaining from credit balance (no longer monthly usage).
  final int carsRemaining;

  /// Display text for keys remaining.
  String get carsRemainingFormatted =>
      carsRemaining == 1 ? '1 key left' : '$carsRemaining keys left';

  /// Whether the shopper can spend another key.
  bool get canUnlock => carsRemaining > 0;
}

// ============== SEARCH PROFILE (v1.6.1) ==============

SearchProfile _newDemoSearchProfile() {
  return SearchProfile(
    userId: 'user_demo_001',
    personalize: true,
    items: [
      MemoryItem(
        id: 'mem_001',
        kind: MemoryKind.budget,
        value: 40000,
        source: MemorySource.onboarding,
        updatedAt: DateTime.now().subtract(const Duration(days: 30)),
      ),
      MemoryItem(
        id: 'mem_002',
        kind: MemoryKind.bodyTypes,
        value: ['SUV', 'Sedan'],
        source: MemorySource.inferred,
        updatedAt: DateTime.now().subtract(const Duration(days: 7)),
        lastUsedAt: DateTime.now().subtract(const Duration(hours: 2)),
      ),
      MemoryItem(
        id: 'mem_003',
        kind: MemoryKind.makes,
        value: ['Toyota', 'Honda', 'Mazda'],
        source: MemorySource.inferred,
        updatedAt: DateTime.now().subtract(const Duration(days: 14)),
      ),
      MemoryItem(
        id: 'mem_004',
        kind: MemoryKind.fuel,
        value: ['Hybrid', 'Gas'],
        source: MemorySource.inferred,
        updatedAt: DateTime.now().subtract(const Duration(days: 5)),
      ),
      MemoryItem(
        id: 'mem_005',
        kind: MemoryKind.location,
        value: {'zip': '94105', 'radius': 50},
        source: MemorySource.explicit,
        updatedAt: DateTime.now().subtract(const Duration(days: 30)),
      ),
    ],
    searches: [
      SavedSearch(
        id: 'search_001',
        filters: SearchFilters(
          makes: ['Toyota'],
          models: ['RAV4'],
          priceMax: 35000,
          zip: '94105',
          radiusMi: 30,
        ),
        lastRunAt: DateTime.now().subtract(const Duration(hours: 2)),
        runCount: 5,
      ),
      SavedSearch(
        id: 'search_002',
        filters: SearchFilters(
          makes: ['Honda'],
          models: ['CR-V'],
          bodyTypes: ['SUV'],
          priceMax: 40000,
          zip: '94105',
          radiusMi: 50,
        ),
        lastRunAt: DateTime.now().subtract(const Duration(days: 3)),
        runCount: 2,
      ),
    ],
  );
}

extension DemoRepositorySearchProfile on DemoRepository {
  static SearchProfile _searchProfile = _newDemoSearchProfile();

  /// Restores the in-memory demo search profile between tests.
  void resetDemoSearchProfile() {
    _searchProfile = _newDemoSearchProfile();
  }

  static SearchProfile get storedProfile => _searchProfile;

  static List<StarterCard> storedStarters() {
    if (!_searchProfile.personalize || _searchProfile.searches.isEmpty) {
      return _genericStarters;
    }

    final starters = <StarterCard>[];
    final lastSearch = _searchProfile.searches.first;
    starters.add(
      StarterCard(
        kind: StarterKind.backToSearch,
        kicker: 'BACK TO YOUR SEARCH',
        title: lastSearch.displayTitle,
        action: StarterAction(mode: 'shop', filters: lastSearch.filters),
      ),
    );
    starters.add(
      const StarterCard(
        kind: StarterKind.priceDrops,
        kicker: 'PRICE DROPS',
        title: '3 price drops on cars like ones you viewed',
        action: StarterAction(mode: 'shop'),
      ),
    );
    starters.add(
      const StarterCard(
        kind: StarterKind.newListings,
        kicker: 'NEW LISTINGS',
        title: '5 new CR-V Hybrids within 30 mi',
        action: StarterAction(mode: 'shop'),
      ),
    );
    starters.add(
      const StarterCard(
        kind: StarterKind.fairPrice,
        kicker: 'FAIR PRICE',
        title: 'Is \$32,995 fair for the RAV4 you viewed?',
        action: StarterAction(
          mode: 'ask',
          prompt: 'Is \$32,995 fair for the 2024 RAV4 Hybrid XLE?',
        ),
      ),
    );
    return starters.take(4).toList();
  }

  /// Stores first-run answers on the shopper and as onboarding memory.
  /// Asking and shopping stay available when these are left blank.
  Future<void> saveOnboardingAnswers({
    int? budgetOtd,
    List<String> bodyTypes = const [],
    TradeInPref tradeIn = TradeInPref.unsure,
    PaymentPref payment = PaymentPref.unsure,
    String? zip,
    bool locationGranted = false,
  }) async {
    final user = await getCurrentUser();
    await updateUser(
      user.copyWith(
        prefs: UserPrefs(
          budgetOtd: budgetOtd ?? user.prefs?.budgetOtd,
          bodyTypes: bodyTypes.isEmpty
              ? (user.prefs?.bodyTypes ?? const [])
              : bodyTypes,
          tradeIn: tradeIn,
          payment: payment,
          radius: user.prefs?.radius ?? 50,
        ),
        zipCode: zip ?? user.zipCode,
        locationState: zip != null
            ? LocationState.zipFallback
            : locationGranted
            ? LocationState.granted
            : user.locationState,
      ),
    );
    if (budgetOtd != null) {
      _remember(MemoryKind.budget, budgetOtd);
    }
    if (bodyTypes.isNotEmpty) {
      _remember(MemoryKind.bodyTypes, bodyTypes);
    }
    if (zip != null && zip.isNotEmpty) {
      _remember(MemoryKind.location, {
        'zip': zip,
        'radius': user.prefs?.radius ?? 50,
      });
    }
  }

  void _remember(MemoryKind kind, Object value) {
    final items = List<MemoryItem>.from(_searchProfile.items);
    final index = items.indexWhere((item) => item.kind == kind);
    final next = MemoryItem(
      id: index >= 0 ? items[index].id : 'mem_onboarding_${kind.name}',
      kind: kind,
      value: value,
      source: MemorySource.onboarding,
      updatedAt: DateTime.now(),
    );
    if (index >= 0) {
      items[index] = next;
    } else {
      items.add(next);
    }
    _searchProfile = _searchProfile.copyWith(items: items);
  }

  List<MemoryItem> chatMemoryItems(Set<String>? enabledIds) {
    if (!_searchProfile.personalize) return const [];
    if (enabledIds == null) return List<MemoryItem>.from(_searchProfile.items);
    return _searchProfile.items
        .where((item) => enabledIds.contains(item.id))
        .toList();
  }

  String? latestSearchTitle() {
    if (_searchProfile.searches.isEmpty) return null;
    return _searchProfile.searches.first.displayTitle;
  }

  void markSavedSearchRun(String searchId) {
    SavedSearch? updated;
    final searches = _searchProfile.searches.map((search) {
      if (search.id != searchId) return search;
      final next = search.copyWith(
        lastRunAt: DateTime.now(),
        runCount: search.runCount + 1,
      );
      updated = next;
      return next;
    }).toList()..sort((a, b) => b.lastRunAt.compareTo(a.lastRunAt));
    _searchProfile = _searchProfile.copyWith(searches: searches);
    final ran = updated;
    if (ran != null) onSavedSearchRun?.call(ran);
  }

  void deleteSavedSearch(String searchId) {
    _searchProfile = _searchProfile.copyWith(
      searches: _searchProfile.searches
          .where((search) => search.id != searchId)
          .toList(),
    );
  }

  void restoreSavedSearch(SavedSearch search, int index) {
    if (_searchProfile.searches.any((item) => item.id == search.id)) return;
    final searches = List<SavedSearch>.from(_searchProfile.searches);
    searches.insert(index.clamp(0, searches.length), search);
    _searchProfile = _searchProfile.copyWith(searches: searches);
  }

  void clearSavedSearches() {
    _searchProfile = _searchProfile.copyWith(searches: const []);
  }

  Future<SearchProfile> updateSearchProfile(SearchProfile profile) async {
    _searchProfile = profile;
    await Future.delayed(const Duration(milliseconds: 300));
    return _searchProfile;
  }

  Future<void> deleteMemoryItem(String itemId) async {
    await Future.delayed(const Duration(milliseconds: 300));
    _searchProfile = _searchProfile.copyWith(
      items: _searchProfile.items.where((i) => i.id != itemId).toList(),
    );
  }

  Future<void> clearHistory() async {
    await Future.delayed(const Duration(milliseconds: 500));
    _searchProfile = SearchProfile(
      userId: _searchProfile.userId,
      personalize: _searchProfile.personalize,
      items: _searchProfile.items
          .where((i) => i.source == MemorySource.explicit)
          .toList(),
      searches: [],
      viewed: [],
    );
  }

  static const _genericStarters = [
    StarterCard(
      kind: StarterKind.generic,
      kicker: 'ASK DREVVY',
      title: 'Which hybrid SUV fits a family of four?',
      action: StarterAction(
        mode: 'ask',
        prompt: 'Which hybrid SUV fits a family of four?',
      ),
    ),
    StarterCard(
      kind: StarterKind.generic,
      kicker: 'FAIR PRICE',
      title: 'Is \$33k fair for a 2024 RAV4 Hybrid?',
      action: StarterAction(
        mode: 'ask',
        prompt: 'Is \$33k fair for a 2024 RAV4 Hybrid?',
      ),
    ),
    StarterCard(
      kind: StarterKind.generic,
      kicker: 'DEALER FEES',
      title: 'Which dealer fees should I never pay?',
      action: StarterAction(
        mode: 'ask',
        prompt: 'Which dealer fees should I never pay?',
      ),
    ),
    StarterCard(
      kind: StarterKind.generic,
      kicker: 'SHOP',
      title: 'Find EVs under \$35k near me',
      action: StarterAction(mode: 'shop', prompt: 'EVs under \$35k'),
    ),
  ];
}

class _AccountEpoch {
  const _AccountEpoch({
    required this.generation,
    required this.userId,
    required this.token,
  });

  final int generation;
  final String? userId;
  final String? token;
}
