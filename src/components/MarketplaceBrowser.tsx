import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Flame, Loader2, Search, SlidersHorizontal, Sparkles, Tag, TrendingUp, X } from 'lucide-react';
import {
  apiRequest,
  ApiClientError,
  type MenuCategoryDTO,
  type MenuHighlightsDTO,
  type MenuItemDTO,
  type PaginationMeta,
  type RestaurantDTO,
} from '../lib/api.ts';
import { MenuCard } from './MenuCard.tsx';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';

interface MarketplaceBrowserProps {
  restaurants: RestaurantDTO[];
  cartQuantities: Map<string, number>;
  onAddToCart: (item: MenuItemDTO) => void;
  onUpdateQty: (itemId: string, delta: number) => void;
}

const PRICE_PRESETS = [
  { id: 'all', label: 'Any Price', min: undefined, max: undefined },
  { id: 'under150', label: 'Under ₹150', min: undefined, max: 150 },
  { id: '150to300', label: '₹150 – ₹300', min: 150, max: 300 },
  { id: '300to500', label: '₹300 – ₹500', min: 300, max: 500 },
  { id: 'over500', label: '₹500+', min: 500, max: undefined },
] as const;

const PAGE_LIMIT = 24;

export function MarketplaceBrowser({
  restaurants,
  cartQuantities,
  onAddToCart,
  onUpdateQty,
}: MarketplaceBrowserProps) {
  const [categories, setCategories] = useState<MenuCategoryDTO[]>([]);
  const [totalCatalogItems, setTotalCatalogItems] = useState(0);
  const [highlights, setHighlights] = useState<MenuHighlightsDTO | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [category, setCategory] = useState('All');
  const [restaurantId, setRestaurantId] = useState('');
  const [vegFilter, setVegFilter] = useState<'all' | 'veg' | 'nonveg'>('all');
  const [pricePreset, setPricePreset] = useState<(typeof PRICE_PRESETS)[number]['id']>('all');
  const [section, setSection] = useState<'all' | 'bestseller' | 'popular' | 'offers' | 'recommended'>('all');
  const [sort, setSort] = useState<'recommended' | 'rating' | 'price_asc' | 'price_desc' | 'prep_time' | 'newest'>('recommended');

  const [items, setItems] = useState<MenuItemDTO[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Debounce search input for efficient database queries
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 280);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Load categories and highlight shelves once
  useEffect(() => {
    let active = true;
    Promise.all([
      apiRequest<{ totalItems: number; categories: MenuCategoryDTO[] }>('/api/menu/categories'),
      apiRequest<MenuHighlightsDTO>('/api/menu/highlights'),
    ])
      .then(([catRes, hlRes]) => {
        if (!active || !mountedRef.current) return;
        setCategories(catRes.categories);
        setTotalCatalogItems(catRes.totalItems);
        setHighlights(hlRes);
      })
      .catch(() => {
        // Non-fatal: grid below surfaces errors clearly
      });
    return () => {
      active = false;
    };
  }, []);

  const buildQueryParams = useCallback(
    (page: number) => {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', String(PAGE_LIMIT));
      params.set('sort', sort);
      params.set('veg', vegFilter);
      params.set('section', section);
      if (debouncedQuery) params.set('q', debouncedQuery);
      if (category && category !== 'All') params.set('category', category);
      if (restaurantId) params.set('restaurantId', restaurantId);
      const preset = PRICE_PRESETS.find((p) => p.id === pricePreset);
      if (preset?.min !== undefined) params.set('minPrice', String(preset.min));
      if (preset?.max !== undefined) params.set('maxPrice', String(preset.max));
      return params.toString();
    },
    [sort, vegFilter, section, debouncedQuery, category, restaurantId, pricePreset]
  );

  // Fetch page 1 whenever filters/sort/search change
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    apiRequest<{ items: MenuItemDTO[]; pagination: PaginationMeta }>(
      `/api/menu/items?${buildQueryParams(1)}`
    )
      .then((res) => {
        if (!active || !mountedRef.current) return;
        setItems(res.items);
        setPagination(res.pagination);
      })
      .catch((err) => {
        if (!active || !mountedRef.current) return;
        setError(err instanceof ApiClientError ? err.message : 'Unable to load menu items');
      })
      .finally(() => {
        if (active && mountedRef.current) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [buildQueryParams]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !pagination?.hasMore) return;
    const nextPage = pagination.page + 1;
    setLoadingMore(true);
    try {
      const res = await apiRequest<{ items: MenuItemDTO[]; pagination: PaginationMeta }>(
        `/api/menu/items?${buildQueryParams(nextPage)}`
      );
      if (!mountedRef.current) return;
      setItems((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const appended = res.items.filter((i) => !seen.has(i.id));
        return [...prev, ...appended];
      });
      setPagination(res.pagination);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof ApiClientError ? err.message : 'Unable to load more items');
    } finally {
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [loading, loadingMore, pagination, buildQueryParams]);

  // Infinite scroll IntersectionObserver
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !pagination?.hasMore || loading) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMore();
        }
      },
      { rootMargin: '240px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pagination?.hasMore, loading, loadMore]);

  const isFiltered = useMemo(
    () =>
      Boolean(debouncedQuery) ||
      category !== 'All' ||
      Boolean(restaurantId) ||
      vegFilter !== 'all' ||
      pricePreset !== 'all' ||
      section !== 'all',
    [debouncedQuery, category, restaurantId, vegFilter, pricePreset, section]
  );

  const clearFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setCategory('All');
    setRestaurantId('');
    setVegFilter('all');
    setPricePreset('all');
    setSection('all');
    setSort('recommended');
  };

  return (
    <div className="space-y-7">
      {/* Search + Quick Section Filters */}
      <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4 space-y-4">
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search biryani, dosa, Guntur snacks, restaurants, areas..."
              className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 pl-9 pr-9 py-2 text-sm text-neutral-900 dark:text-white focus:border-tomato-500 focus:outline-none"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setSearchInput('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          <select
            aria-label="Sort dishes"
            value={sort}
            onChange={(e) => setSort(e.target.value as typeof sort)}
            className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-xs font-medium text-neutral-900 dark:text-white"
          >
            <option value="recommended">Sort: Recommended</option>
            <option value="rating">Sort: Top Rated</option>
            <option value="price_asc">Price: Low to High</option>
            <option value="price_desc">Price: High to Low</option>
            <option value="prep_time">Fastest Prep Time</option>
            <option value="newest">Newest Added</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-neutral-500 mr-1">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Filters:
          </span>

          {/* Veg / Non-Veg */}
          {(['all', 'veg', 'nonveg'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setVegFilter(mode)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors ${
                vegFilter === mode
                  ? mode === 'veg'
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                    : mode === 'nonveg'
                    ? 'border-red-600 bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300'
                    : 'border-tomato-500 bg-tomato-50 text-tomato-700 dark:bg-tomato-500/15 dark:text-tomato-300'
                  : 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-neutral-400'
              }`}
            >
              {mode === 'all' ? 'All Diet' : mode === 'veg' ? 'Veg Only' : 'Non-Veg'}
            </button>
          ))}

          {/* Price Preset */}
          <select
            aria-label="Filter by price"
            value={pricePreset}
            onChange={(e) => setPricePreset(e.target.value as typeof pricePreset)}
            className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-2.5 py-1 text-xs font-medium text-neutral-700 dark:text-neutral-200"
          >
            {PRICE_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>

          {/* Restaurant Filter */}
          <select
            aria-label="Filter by restaurant"
            value={restaurantId}
            onChange={(e) => setRestaurantId(e.target.value)}
            className="max-w-[200px] rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-2.5 py-1 text-xs font-medium text-neutral-700 dark:text-neutral-200"
          >
            <option value="">All Restaurants ({restaurants.length})</option>
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>

          {/* Collection Quick Filter */}
          {(
            [
              { id: 'all', label: 'All Dishes' },
              { id: 'bestseller', label: 'Bestsellers' },
              { id: 'popular', label: 'Popular' },
              { id: 'offers', label: 'Offers' },
              { id: 'recommended', label: 'Recommended' },
            ] as const
          ).map((sec) => (
            <button
              key={sec.id}
              type="button"
              onClick={() => setSection(sec.id)}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                section === sec.id
                  ? 'border-neutral-900 bg-neutral-900 text-white dark:border-white dark:bg-white dark:text-neutral-900'
                  : 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:border-neutral-400'
              }`}
            >
              {sec.label}
            </button>
          ))}

          {isFiltered && (
            <button
              type="button"
              onClick={clearFilters}
              className="ml-auto text-xs font-semibold text-tomato-500 hover:underline"
            >
              Reset all
            </button>
          )}
        </div>
      </div>

      {/* 20-Category Horizontal Visual Scroller */}
      {categories.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-neutral-900 dark:text-white">
              Browse Categories ({categories.length})
            </h2>
            <span className="font-mono text-xs text-neutral-500 tabular-nums">
              {totalCatalogItems} live dishes
            </span>
          </div>
          <div className="flex gap-2.5 overflow-x-auto pb-2">
            <button
              type="button"
              onClick={() => setCategory('All')}
              className={`flex shrink-0 items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                category === 'All'
                  ? 'border-tomato-500 bg-tomato-50 dark:bg-tomato-500/10 text-tomato-700 dark:text-tomato-300'
                  : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300 hover:border-neutral-400'
              }`}
            >
              <span>All</span>
              <span className="font-mono text-[11px] text-neutral-500 tabular-nums">
                {totalCatalogItems}
              </span>
            </button>
            {categories.map((cat) => (
              <button
                key={cat.name}
                type="button"
                onClick={() => setCategory(category === cat.name ? 'All' : cat.name)}
                className={`flex shrink-0 items-center gap-2 rounded-xl border pr-3 pl-1.5 py-1.5 text-xs font-semibold transition-colors ${
                  category === cat.name
                    ? 'border-tomato-500 bg-tomato-50 dark:bg-tomato-500/10 text-tomato-700 dark:text-tomato-300'
                    : 'border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-300 hover:border-neutral-400'
                }`}
              >
                <img
                  src={cat.imageUrl}
                  alt={cat.name}
                  loading="lazy"
                  className="h-7 w-7 rounded-lg object-cover shrink-0"
                />
                <span className="whitespace-nowrap">{cat.name}</span>
                <span className="font-mono text-[11px] text-neutral-500 tabular-nums">
                  {cat.count}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Highlight Shelves when browsing unfiltered */}
      {!isFiltered && highlights && (
        <div className="space-y-6">
          {(
            [
              { key: 'bestsellers', title: 'Bestsellers in Guntur', icon: Flame, data: highlights.bestsellers, filterKey: 'bestseller' },
              { key: 'offers', title: 'Top Offers & Deals', icon: Tag, data: highlights.offers, filterKey: 'offers' },
              { key: 'popular', title: 'Popular Right Now', icon: TrendingUp, data: highlights.popular, filterKey: 'popular' },
              { key: 'recommended', title: 'Recommended For You', icon: Sparkles, data: highlights.recommended, filterKey: 'recommended' },
            ] as const
          )
            .filter((shelf) => shelf.data.length > 0)
            .map((shelf) => {
              const Icon = shelf.icon;
              return (
                <section key={shelf.key} className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white inline-flex items-center gap-2">
                      <Icon className="h-4 w-4 text-tomato-500" />
                      {shelf.title}
                    </h2>
                    <button
                      type="button"
                      onClick={() => setSection(shelf.filterKey)}
                      className="text-xs font-semibold text-tomato-500 hover:underline"
                    >
                      View all
                    </button>
                  </div>
                  <div className="flex gap-4 overflow-x-auto pb-2">
                    {shelf.data.slice(0, 8).map((item) => (
                      <MenuCard
                        key={`${shelf.key}-${item.id}`}
                        item={item}
                        compact
                        cartQty={cartQuantities.get(item.id) ?? 0}
                        onAdd={onAddToCart}
                        onUpdateQty={onUpdateQty}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
        </div>
      )}

      {/* Main Paginated Infinite-Scroll Marketplace Grid */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-white">
            {category !== 'All' ? category : section !== 'all' ? `${section.charAt(0).toUpperCase()}${section.slice(1)} Dishes` : 'All Dishes'}
          </h2>
          {pagination && (
            <p className="font-mono text-xs text-neutral-500 tabular-nums">
              Showing {items.length} of {pagination.total} dishes
            </p>
          )}
        </div>

        {error && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
            {error}
          </div>
        )}

        {loading ? (
          <SkeletonRows count={6} />
        ) : items.length === 0 ? (
          <EmptyNotice
            title="No dishes match your filters"
            description="Try clearing a filter, switching Veg/Non-Veg, or searching a broader dish name."
            actionLabel="Clear Filters"
            onAction={clearFilters}
          />
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
              {items.map((item) => (
                <MenuCard
                  key={item.id}
                  item={item}
                  cartQty={cartQuantities.get(item.id) ?? 0}
                  onAdd={onAddToCart}
                  onUpdateQty={onUpdateQty}
                />
              ))}
            </div>

            {/* Infinite scroll sentinel + accessible load more fallback */}
            <div ref={sentinelRef} className="pt-4 flex flex-col items-center justify-center gap-2">
              {loadingMore && (
                <span className="inline-flex items-center gap-2 text-xs text-neutral-500">
                  <Loader2 className="h-4 w-4 animate-spin text-tomato-500" />
                  Loading more dishes...
                </span>
              )}
              {pagination?.hasMore && !loadingMore && (
                <button
                  type="button"
                  onClick={() => void loadMore()}
                  className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-5 py-2 text-xs font-semibold text-neutral-800 dark:text-neutral-200 hover:border-tomato-500 hover:text-tomato-500"
                >
                  Load More Dishes ({pagination.total - items.length} remaining)
                </button>
              )}
              {!pagination?.hasMore && items.length > 0 && (
                <p className="text-xs text-neutral-400">
                  You have viewed all {pagination?.total ?? items.length} matching dishes.
                </p>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
