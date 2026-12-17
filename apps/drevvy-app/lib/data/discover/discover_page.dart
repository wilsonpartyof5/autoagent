import '../models/listing.dart';

class DiscoverPage {
  const DiscoverPage({
    required this.listings,
    required this.page,
    required this.hasNextPage,
    this.total,
    this.title,
  });

  final List<Listing> listings;
  final int page;
  final bool hasNextPage;
  final int? total;

  /// Server heading, such as "Showing 100 of 288" or "84 cars".
  final String? title;
}
