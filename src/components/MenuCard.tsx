import { Clock, Plus, Minus, Star } from 'lucide-react';
import { formatCurrency } from '../shared/types.ts';
import { getCategoryImage } from '../shared/marketplace.ts';
import type { MenuItemDTO } from '../lib/api.ts';

interface MenuCardProps {
  item: MenuItemDTO;
  cartQty?: number;
  onAdd: (item: MenuItemDTO) => void;
  onUpdateQty?: (itemId: string, delta: number) => void;
  compact?: boolean;
}

export function MenuCard({
  item,
  cartQty = 0,
  onAdd,
  onUpdateQty,
  compact = false,
}: MenuCardProps) {
  const isVeg = item.isVeg !== false;
  const imgSrc = item.imageUrl || getCategoryImage(item.category);
  const hasOffer = (item.offerDiscountPct ?? 0) > 0;

  return (
    <div
      className={`group flex flex-col overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700 ${
        compact ? 'w-64 shrink-0' : 'h-full'
      }`}
    >
      <div className="relative aspect-[4/3] w-full overflow-hidden bg-neutral-100 dark:bg-neutral-800">
        <img
          src={imgSrc}
          alt={item.name}
          loading="lazy"
          decoding="async"
          onError={(e) => {
            const target = e.currentTarget;
            const fallback = getCategoryImage(item.category);
            if (!target.src.endsWith(fallback)) {
              target.src = fallback;
            }
          }}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
        />
        {hasOffer && (
          <span className="absolute left-2.5 top-2.5 rounded-md bg-tomato-500 px-2 py-0.5 text-[11px] font-bold text-white shadow-xs">
            {item.offerDiscountPct}% OFF
          </span>
        )}
        {item.isBestseller && (
          <span className="absolute right-2.5 top-2.5 rounded-md bg-neutral-900/85 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur-xs">
            Bestseller
          </span>
        )}
      </div>

      <div className="flex flex-1 flex-col p-3.5">
        <div className="flex items-start gap-2">
          <span
            aria-label={isVeg ? 'Vegetarian' : 'Non-vegetarian'}
            title={isVeg ? 'Vegetarian' : 'Non-vegetarian'}
            className={`mt-1 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
              isVeg ? 'border-emerald-600' : 'border-red-600'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${isVeg ? 'bg-emerald-600' : 'bg-red-600'}`}
            />
          </span>
          <h3 className="line-clamp-1 text-sm font-semibold text-neutral-900 dark:text-white">
            {item.name}
          </h3>
        </div>

        <p className="mt-1 line-clamp-2 text-xs text-neutral-500 dark:text-neutral-400">
          {item.description || item.category}
        </p>

        {item.restaurant && (
          <p className="mt-1.5 truncate text-[11px] font-medium text-neutral-600 dark:text-neutral-300">
            {item.restaurant.name}
            {item.restaurant.area ? ` · ${item.restaurant.area}` : ''}
          </p>
        )}

        <div className="mt-2 flex items-center gap-3 text-[11px] text-neutral-500 dark:text-neutral-400">
          <span className="inline-flex items-center gap-1 font-mono tabular-nums text-neutral-700 dark:text-neutral-200">
            <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
            {(item.rating ?? 4.3).toFixed(1)}
          </span>
          <span className="inline-flex items-center gap-1 font-mono tabular-nums">
            <Clock className="h-3 w-3" />
            {item.prepTimeMins ?? 20} min
          </span>
        </div>

        <div className="mt-auto flex items-center justify-between gap-2 pt-3 border-t border-neutral-100 dark:border-neutral-800/80">
          <div className="flex items-baseline gap-1.5">
            <span className="font-mono text-sm font-bold text-neutral-900 dark:text-white tabular-nums">
              {formatCurrency(item.price)}
            </span>
            {hasOffer && item.originalPrice && item.originalPrice > item.price && (
              <span className="font-mono text-[11px] text-neutral-400 line-through tabular-nums">
                {formatCurrency(item.originalPrice)}
              </span>
            )}
          </div>

          {cartQty > 0 && onUpdateQty ? (
            <div className="inline-flex items-center gap-1 rounded-lg border border-tomato-500 bg-tomato-50 dark:bg-tomato-500/10 px-1 py-0.5">
              <button
                type="button"
                onClick={() => onUpdateQty(item.id, -1)}
                aria-label="Decrease quantity"
                className="rounded p-1 text-tomato-600 dark:text-tomato-400 hover:bg-white/70 dark:hover:bg-neutral-900"
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="min-w-4 text-center font-mono text-xs font-bold text-tomato-600 dark:text-tomato-400 tabular-nums">
                {cartQty}
              </span>
              <button
                type="button"
                onClick={() => onUpdateQty(item.id, 1)}
                aria-label="Increase quantity"
                className="rounded p-1 text-tomato-600 dark:text-tomato-400 hover:bg-white/70 dark:hover:bg-neutral-900"
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!item.isAvailable}
              onClick={() => onAdd(item)}
              className="inline-flex items-center gap-1 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-semibold text-neutral-900 dark:text-white transition-colors hover:border-tomato-500 hover:bg-tomato-500 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              {item.isAvailable ? 'Add' : 'Unavailable'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
