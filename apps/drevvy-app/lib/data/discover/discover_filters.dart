import '../models/chat.dart';
import 'discover_query_parser.dart';

/// Allow-listed Discover search filters from `docs/discover-public-api.md`.
///
/// ZIP is not a filter. The server rejects it. Coordinates live on the request,
/// not in this object.
class DiscoverFilters {
  const DiscoverFilters({
    this.make,
    this.model,
    this.trim,
    this.yearMin,
    this.yearMax,
    this.priceMin,
    this.priceMax,
    this.milesMax,
    this.condition,
    this.bodyType,
    this.radiusMiles = 25,
    this.exteriorColor,
    this.drivetrain,
    this.powertrainType,
    this.fuelType,
    this.seatingCapacity,
    this.thirdRow = false,
  });

  static const bodyTypes = <String>[
    'Pickup',
    'SUV',
    'Sedan',
    'Minivan',
    'Cargo Van',
    'Passenger Van',
    'Coupe',
    'Hatchback',
    'Wagon',
    'Convertible',
  ];

  static const conditions = <String>['new', 'used', 'certified'];

  static const drivetrains = <String>['AWD', '4WD', 'FWD', 'RWD'];

  static const powertrains = <String>[
    'BEV',
    'HEV',
    'PHEV',
    'MHEV',
    'FCEV',
    'EREV',
    'Combustion',
  ];

  static const fuels = <String>['Diesel'];

  static final colorPattern = RegExp(r"^[A-Za-z0-9][A-Za-z0-9 .,'-]{0,79}$");

  final String? make;
  final String? model;
  final String? trim;
  final int? yearMin;
  final int? yearMax;
  final int? priceMin;
  final int? priceMax;
  final int? milesMax;
  final String? condition;
  final String? bodyType;
  final int radiusMiles;
  final String? exteriorColor;
  final String? drivetrain;
  final String? powertrainType;
  final String? fuelType;
  final int? seatingCapacity;
  final bool thirdRow;

  DiscoverFilters copyWith({
    String? make,
    String? model,
    String? trim,
    int? yearMin,
    int? yearMax,
    int? priceMin,
    int? priceMax,
    int? milesMax,
    String? condition,
    String? bodyType,
    int? radiusMiles,
    String? exteriorColor,
    String? drivetrain,
    String? powertrainType,
    String? fuelType,
    int? seatingCapacity,
    bool? thirdRow,
    bool clearModel = false,
    bool clearTrim = false,
    bool clearMake = false,
  }) {
    return DiscoverFilters(
      make: clearMake ? null : make ?? this.make,
      model: clearModel ? null : model ?? this.model,
      trim: clearTrim ? null : trim ?? this.trim,
      yearMin: yearMin ?? this.yearMin,
      yearMax: yearMax ?? this.yearMax,
      priceMin: priceMin ?? this.priceMin,
      priceMax: priceMax ?? this.priceMax,
      milesMax: milesMax ?? this.milesMax,
      condition: condition ?? this.condition,
      bodyType: bodyType ?? this.bodyType,
      radiusMiles: radiusMiles ?? this.radiusMiles,
      exteriorColor: exteriorColor ?? this.exteriorColor,
      drivetrain: drivetrain ?? this.drivetrain,
      powertrainType: powertrainType ?? this.powertrainType,
      fuelType: fuelType ?? this.fuelType,
      seatingCapacity: seatingCapacity ?? this.seatingCapacity,
      thirdRow: thirdRow ?? this.thirdRow,
    );
  }

  /// Shop composer text becomes filters through [parseDiscoverQuery].
  ///
  /// Only known words become filters. A sentence like
  /// "150s under \$45k in fort mill South Carolina" becomes Ford F-150 with
  /// a 45,000 max price. The place is not a filter here; coordinates come
  /// from the shopper's chosen location. An unknown word never becomes `make`.
  DiscoverFilters withQuery(String query) {
    final text = query.trim();
    if (text.isEmpty) return this;
    final parsed = parseDiscoverQuery(text);
    final hasMake = parsed.make != null;
    return DiscoverFilters(
      make: hasMake ? parsed.make : make,
      model: hasMake ? parsed.model : model,
      trim: hasMake ? null : trim,
      yearMin: parsed.yearMin ?? yearMin,
      yearMax: parsed.yearMax ?? yearMax,
      priceMin: parsed.priceMin ?? priceMin,
      priceMax: parsed.priceMax ?? priceMax,
      milesMax: parsed.milesMax ?? milesMax,
      condition: parsed.condition ?? condition,
      bodyType: parsed.bodyType ?? bodyType,
      radiusMiles: radiusMiles,
      exteriorColor: exteriorColor,
      drivetrain: drivetrain,
      powertrainType: powertrainType,
      fuelType: fuelType,
      seatingCapacity: seatingCapacity,
      thirdRow: thirdRow,
    );
  }

  /// Maps a saved demo filter onto the public contract. ZIP is dropped.
  factory DiscoverFilters.fromSearchFilters(SearchFilters filters) {
    String? first(List<String> values) {
      for (final value in values) {
        final trimmed = value.trim();
        if (trimmed.isNotEmpty) return trimmed;
      }
      return null;
    }

    final body = first(filters.bodyTypes);
    final condition = filters.condition?.trim().toLowerCase();
    final radius = filters.radiusMi;
    return DiscoverFilters(
      make: first(filters.makes),
      model: first(filters.models),
      trim: first(filters.trims),
      yearMin: filters.yearMin,
      yearMax: filters.yearMax,
      priceMax: filters.priceMax,
      milesMax: filters.milesMax,
      condition: conditions.contains(condition) ? condition : null,
      bodyType: bodyTypes.contains(body) ? body : null,
      radiusMiles: radius == null ? 25 : radius.clamp(1, 100).toInt(),
    );
  }

  /// Ask `filters` replace Shop filters. Values outside the Ask allowlists
  /// are left off so the next search is that Ask, not the previous one.
  factory DiscoverFilters.fromAskFilters(Map<String, dynamic> raw) {
    String? text(Object? value) {
      if (value is! String) return null;
      final trimmed = value.trim();
      return trimmed.isEmpty ? null : trimmed;
    }

    int? whole(Object? value) {
      if (value is int) return value;
      if (value is num && value.isFinite && value == value.roundToDouble()) {
        return value.toInt();
      }
      return null;
    }

    String? oneOf(String? value, List<String> options) {
      if (value == null) return null;
      return options.contains(value) ? value : null;
    }

    final color = text(raw['exteriorColor']);
    final seats = whole(raw['seatingCapacity']);
    final radius = whole(raw['radiusMiles']);
    final third = raw['thirdRow'];
    final exactYear = whole(raw['year']);
    return DiscoverFilters(
      make: text(raw['make']),
      model: text(raw['model']),
      trim: text(raw['trim']),
      yearMin: whole(raw['minYear'] ?? raw['year_min']) ?? exactYear,
      yearMax: whole(raw['maxYear'] ?? raw['year_max']) ?? exactYear,
      priceMin: whole(raw['minPrice'] ?? raw['price_min']),
      priceMax: whole(raw['maxPrice'] ?? raw['price_max']),
      milesMax: whole(raw['maxMiles'] ?? raw['miles_max']),
      condition: oneOf(text(raw['condition'])?.toLowerCase(), conditions),
      bodyType: oneOf(text(raw['bodyType'] ?? raw['body_type']), bodyTypes),
      radiusMiles: radius == null ? 25 : radius.clamp(1, 100).toInt(),
      exteriorColor: color != null && colorPattern.hasMatch(color) ? color : null,
      drivetrain: oneOf(text(raw['drivetrain']), drivetrains),
      powertrainType: oneOf(text(raw['powertrainType']), powertrains),
      fuelType: oneOf(text(raw['fuelType']), fuels),
      seatingCapacity: seats != null && seats >= 1 && seats <= 15 ? seats : null,
      thirdRow: third == true || third == 1,
    );
  }

  String? validate({DateTime? now}) {
    final yearCap = (now ?? DateTime.now()).year + 1;
    if (radiusMiles < 1 || radiusMiles > 100) {
      return 'Radius must be between 1 and 100 miles.';
    }
    String? range(String label, int? value, int min, int max) {
      if (value == null) return null;
      if (value < min || value > max) {
        return '$label must be between $min and $max.';
      }
      return null;
    }

    final priceMinError = range('Minimum price', priceMin, 0, 500000);
    if (priceMinError != null) return priceMinError;
    final priceMaxError = range('Maximum price', priceMax, 0, 500000);
    if (priceMaxError != null) return priceMaxError;
    if (priceMin != null && priceMax != null && priceMin! > priceMax!) {
      return 'Minimum price cannot be above the maximum.';
    }
    final milesError = range('Maximum miles', milesMax, 0, 400000);
    if (milesError != null) return milesError;
    final yearMinError = range('Start year', yearMin, 1990, yearCap);
    if (yearMinError != null) return yearMinError;
    final yearMaxError = range('End year', yearMax, 1990, yearCap);
    if (yearMaxError != null) return yearMaxError;
    if (yearMin != null && yearMax != null && yearMin! > yearMax!) {
      return 'The start year cannot be after the end year.';
    }
    if (condition != null && !conditions.contains(condition)) {
      return 'That condition is not supported.';
    }
    if (bodyType != null && !bodyTypes.contains(bodyType)) {
      return 'That body type is not supported.';
    }
    if (drivetrain != null && !drivetrains.contains(drivetrain)) {
      return 'That drivetrain is not supported.';
    }
    if (powertrainType != null && !powertrains.contains(powertrainType)) {
      return 'That powertrain is not supported.';
    }
    if (fuelType != null && !fuels.contains(fuelType)) {
      return 'That fuel is not supported.';
    }
    if (exteriorColor != null && !colorPattern.hasMatch(exteriorColor!.trim())) {
      return 'That color is not supported.';
    }
    if (seatingCapacity != null && (seatingCapacity! < 1 || seatingCapacity! > 15)) {
      return 'Seats must be between 1 and 15.';
    }
    final names = <(String?, int)>[
      (make, 40),
      (model, 60),
      (trim, 40),
    ];
    for (final (name, partMax) in names) {
      if (name == null) continue;
      final trimmed = name.trim();
      final parts = trimmed.split(',');
      final tooLong = trimmed.length > 80 ||
          parts.any((part) => part.trim().length > partMax);
      if (tooLong) {
        return 'Make, model, and trim must be $partMax characters or fewer.';
      }
    }
    return null;
  }

  Map<String, Object> toJson() {
    final filters = <String, Object>{};
    void putString(String key, String? value) {
      final trimmed = value?.trim();
      if (trimmed == null || trimmed.isEmpty) return;
      filters[key] = trimmed;
    }

    putString('make', make);
    putString('model', model);
    putString('trim', trim);
    if (yearMin != null) filters['year_min'] = yearMin!;
    if (yearMax != null) filters['year_max'] = yearMax!;
    if (priceMin != null) filters['price_min'] = priceMin!;
    if (priceMax != null) filters['price_max'] = priceMax!;
    if (milesMax != null) filters['miles_max'] = milesMax!;
    putString('condition', condition);
    putString('body_type', bodyType);
    putString('exteriorColor', exteriorColor);
    putString('drivetrain', drivetrain);
    putString('powertrainType', powertrainType);
    putString('fuelType', fuelType);
    if (seatingCapacity != null && !thirdRow) {
      filters['seatingCapacity'] = seatingCapacity!;
    }
    if (thirdRow) filters['thirdRow'] = 1;
    return filters;
  }
}
