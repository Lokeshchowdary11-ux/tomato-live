import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import {
  apiRequest,
  ApiClientError,
  type MenuItemDTO,
  type PaginationMeta,
} from '../lib/api.ts';
import { formatCurrency } from '../shared/types.ts';
import { FOOD_CATEGORIES, getCategoryImage } from '../shared/marketplace.ts';
import { EmptyNotice, SkeletonRows } from './UiPrimitives.tsx';

interface MenuManagerProps {
  token: string;
  restaurantId: string;
  restaurantName?: string;
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void;
}

interface MenuFormState {
  name: string;
  description: string;
  category: string;
  price: string;
  offerDiscountPct: string;
  imageUrl: string;
  isVeg: boolean;
  prepTimeMins: string;
  rating: string;
  isBestseller: boolean;
  isPopular: boolean;
  isRecommended: boolean;
  isAvailable: boolean;
}

const DEFAULT_FORM: MenuFormState = {
  name: '',
  description: '',
  category: 'Biryani',
  price: '',
  offerDiscountPct: '0',
  imageUrl: '',
  isVeg: true,
  prepTimeMins: '20',
  rating: '4.4',
  isBestseller: false,
  isPopular: false,
  isRecommended: false,
  isAvailable: true,
};

export function MenuManager({ token, restaurantId, restaurantName, onToast }: MenuManagerProps) {
  const [items, setItems] = useState<MenuItemDTO[]>([]);
  const [pagination, setPagination] = useState<PaginationMeta | null>(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<MenuItemDTO | null>(null);
  const [form, setForm] = useState<MenuFormState>(DEFAULT_FORM);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [restaurantId, categoryFilter]);

  const loadMenu = useCallback(async () => {
    if (!restaurantId) return;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({
      page: String(page),
      limit: '20',
      availableOnly: 'false',
    });
    if (debouncedSearch) params.set('q', debouncedSearch);
    if (categoryFilter !== 'All') params.set('category', categoryFilter);

    try {
      const res = await apiRequest<{ items: MenuItemDTO[]; pagination: PaginationMeta }>(
        `/api/restaurants/${encodeURIComponent(restaurantId)}/menu?${params.toString()}`,
        { token }
      );
      if (!mountedRef.current) return;
      setItems(res.items);
      setPagination(res.pagination);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof ApiClientError ? err.message : 'Unable to load menu items');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [restaurantId, page, debouncedSearch, categoryFilter, token]);

  useEffect(() => {
    void loadMenu();
  }, [loadMenu]);

  const openCreateModal = () => {
    setEditingItem(null);
    setForm(DEFAULT_FORM);
    setModalOpen(true);
  };

  const openEditModal = (item: MenuItemDTO) => {
    setEditingItem(item);
    setForm({
      name: item.name,
      description: item.description,
      category: item.category,
      price: String(item.price),
      offerDiscountPct: String(item.offerDiscountPct ?? 0),
      imageUrl: item.imageUrl || '',
      isVeg: item.isVeg !== false,
      prepTimeMins: String(item.prepTimeMins ?? 20),
      rating: String(item.rating ?? 4.3),
      isBestseller: Boolean(item.isBestseller),
      isPopular: Boolean(item.isPopular),
      isRecommended: Boolean(item.isRecommended),
      isAvailable: item.isAvailable,
    });
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const numericPrice = Number(form.price);
    if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
      onToast('error', 'Please enter a valid positive INR price');
      return;
    }

    const payload = {
      name: form.name.trim(),
      description: form.description.trim(),
      category: form.category.trim(),
      price: numericPrice,
      offerDiscountPct: Math.min(90, Math.max(0, Number(form.offerDiscountPct) || 0)),
      imageUrl: form.imageUrl.trim() || getCategoryImage(form.category.trim()),
      isVeg: form.isVeg,
      prepTimeMins: Math.min(180, Math.max(1, Number(form.prepTimeMins) || 20)),
      rating: Math.min(5, Math.max(1, Number(form.rating) || 4.3)),
      isBestseller: form.isBestseller,
      isPopular: form.isPopular,
      isRecommended: form.isRecommended,
      isAvailable: form.isAvailable,
    };

    setSaving(true);
    try {
      if (editingItem) {
        await apiRequest(`/api/menu/items/${encodeURIComponent(editingItem.id)}`, {
          method: 'PATCH',
          token,
          body: payload,
        });
        onToast('success', `Updated "${payload.name}"`);
      } else {
        await apiRequest(`/api/restaurants/${encodeURIComponent(restaurantId)}/menu`, {
          method: 'POST',
          token,
          body: payload,
        });
        onToast('success', `Added "${payload.name}" to menu`);
      }
      setModalOpen(false);
      await loadMenu();
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Unable to save menu item');
    } finally {
      setSaving(false);
    }
  };

  const toggleAvailability = async (item: MenuItemDTO) => {
    setBusyId(item.id);
    try {
      await apiRequest(`/api/menu/items/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        token,
        body: { isAvailable: !item.isAvailable },
      });
      setItems((prev) =>
        prev.map((m) => (m.id === item.id ? { ...m, isAvailable: !m.isAvailable } : m))
      );
      onToast('info', `${item.name} marked ${!item.isAvailable ? 'available' : 'unavailable'}.`);
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Unable to toggle availability');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: MenuItemDTO) => {
    setBusyId(item.id);
    try {
      await apiRequest(`/api/menu/items/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        token,
      });
      setConfirmDeleteId(null);
      onToast('success', `Deleted "${item.name}" (existing historical orders preserved)`);
      await loadMenu();
    } catch (err) {
      onToast('error', err instanceof ApiClientError ? err.message : 'Unable to delete item');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-lg font-semibold text-neutral-900 dark:text-white">
            Unlimited Menu Management{restaurantName ? ` — ${restaurantName}` : ''}
          </h2>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Add, edit, toggle stock, or remove menu items permanently in Neon PostgreSQL.
            {pagination ? ` (${pagination.total} items)` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadMenu()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-2 text-xs font-semibold hover:bg-neutral-50 dark:hover:bg-neutral-900"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-1.5 rounded-lg bg-tomato-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-tomato-600"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Food Item
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="h-4 w-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search items in this menu..."
            className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 pl-9 pr-3 py-2 text-xs"
          />
        </div>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-950 px-3 py-2 text-xs font-medium"
        >
          <option value="All">All Categories</option>
          {FOOD_CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-sm text-amber-900 dark:text-amber-200">
          {error}
        </div>
      )}

      {loading ? (
        <SkeletonRows count={4} />
      ) : items.length === 0 ? (
        <EmptyNotice
          title="No menu items found"
          description="Add your first dish or clear the search filter."
          actionLabel="Add Food Item"
          onAction={openCreateModal}
        />
      ) : (
        <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-neutral-50 dark:bg-neutral-800/50 text-xs text-neutral-500">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">Dish</th>
                  <th className="px-4 py-2.5 text-left font-medium">Category</th>
                  <th className="px-4 py-2.5 text-left font-medium">Type</th>
                  <th className="px-4 py-2.5 text-right font-medium">Price</th>
                  <th className="px-4 py-2.5 text-center font-medium">Stock</th>
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {items.map((item) => (
                  <tr key={item.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/30">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <img
                          src={item.imageUrl || getCategoryImage(item.category)}
                          alt={item.name}
                          loading="lazy"
                          className="h-10 w-10 rounded-lg object-cover shrink-0 bg-neutral-100"
                        />
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-neutral-900 dark:text-white text-xs">
                            {item.name}
                          </p>
                          <p className="truncate text-[11px] text-neutral-500 max-w-xs">
                            {item.description || '—'}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs text-neutral-600 dark:text-neutral-300">
                      {item.category}
                    </td>
                    <td className="px-4 py-3 text-xs">
                      <span
                        className={
                          item.isVeg !== false
                            ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                            : 'text-red-600 dark:text-red-400 font-semibold'
                        }
                      >
                        {item.isVeg !== false ? 'Veg' : 'Non-Veg'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-xs font-semibold tabular-nums">
                      {formatCurrency(item.price)}
                      {(item.offerDiscountPct ?? 0) > 0 && (
                        <span className="ml-1.5 text-[10px] text-tomato-500">
                          (-{item.offerDiscountPct}%)
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-center">
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void toggleAvailability(item)}
                        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                          item.isAvailable
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400'
                        }`}
                      >
                        {item.isAvailable ? 'In Stock' : 'Hidden'}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openEditModal(item)}
                          aria-label={`Edit ${item.name}`}
                          className="rounded-md border border-neutral-200 dark:border-neutral-700 p-1.5 text-neutral-600 dark:text-neutral-300 hover:border-tomato-500 hover:text-tomato-500"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        {confirmDeleteId === item.id ? (
                          <button
                            type="button"
                            disabled={busyId === item.id}
                            onClick={() => void handleDelete(item)}
                            className="inline-flex items-center gap-1 rounded-md bg-red-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-red-700"
                          >
                            <Check className="h-3 w-3" />
                            Confirm
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(item.id)}
                            aria-label={`Delete ${item.name}`}
                            className="rounded-md border border-neutral-200 dark:border-neutral-700 p-1.5 text-neutral-600 dark:text-neutral-300 hover:border-red-500 hover:text-red-500"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {pagination && pagination.totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-neutral-200 dark:border-neutral-800 px-4 py-3 text-xs">
              <span className="font-mono text-neutral-500 tabular-nums">
                Page {pagination.page} of {pagination.totalPages} ({pagination.total} items)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="rounded-md border border-neutral-300 dark:border-neutral-700 px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={!pagination.hasMore}
                  onClick={() => setPage((p) => p + 1)}
                  className="rounded-md border border-neutral-300 dark:border-neutral-700 px-3 py-1 font-semibold disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6 shadow-xl">
            <div className="flex items-center justify-between pb-4 border-b border-neutral-200 dark:border-neutral-800">
              <h3 className="font-display text-lg font-bold text-neutral-900 dark:text-white">
                {editingItem ? 'Edit Food Item' : 'Add Food Item'}
              </h3>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                  Dish Name *
                </label>
                <input
                  required
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  placeholder="e.g. Guntur Gongura Chicken Biryani"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                  Description
                </label>
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="Ingredients, spice level, portion details..."
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                    Category *
                  </label>
                  <select
                    value={form.category}
                    onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm"
                  >
                    {FOOD_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                    Price (INR) *
                  </label>
                  <input
                    required
                    min="1"
                    step="1"
                    type="number"
                    value={form.price}
                    onChange={(e) => setForm((f) => ({ ...f, price: e.target.value }))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                    Offer %
                  </label>
                  <input
                    min="0"
                    max="90"
                    type="number"
                    value={form.offerDiscountPct}
                    onChange={(e) => setForm((f) => ({ ...f, offerDiscountPct: e.target.value }))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                    Prep Mins
                  </label>
                  <input
                    min="1"
                    max="180"
                    type="number"
                    value={form.prepTimeMins}
                    onChange={(e) => setForm((f) => ({ ...f, prepTimeMins: e.target.value }))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                    Rating (1-5)
                  </label>
                  <input
                    min="1"
                    max="5"
                    step="0.1"
                    type="number"
                    value={form.rating}
                    onChange={(e) => setForm((f) => ({ ...f, rating: e.target.value }))}
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm font-mono tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-neutral-700 dark:text-neutral-300 mb-1">
                  Image URL (leave empty to use verified category photo)
                </label>
                <input
                  type="text"
                  value={form.imageUrl}
                  onChange={(e) => setForm((f) => ({ ...f, imageUrl: e.target.value }))}
                  placeholder={getCategoryImage(form.category)}
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-xs font-mono"
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 text-xs">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isVeg}
                    onChange={(e) => setForm((f) => ({ ...f, isVeg: e.target.checked }))}
                  />
                  Vegetarian
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isAvailable}
                    onChange={(e) => setForm((f) => ({ ...f, isAvailable: e.target.checked }))}
                  />
                  Available
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isBestseller}
                    onChange={(e) => setForm((f) => ({ ...f, isBestseller: e.target.checked }))}
                  />
                  Bestseller
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isPopular}
                    onChange={(e) => setForm((f) => ({ ...f, isPopular: e.target.checked }))}
                  />
                  Popular
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.isRecommended}
                    onChange={(e) => setForm((f) => ({ ...f, isRecommended: e.target.checked }))}
                  />
                  Recommended
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-4 border-t border-neutral-200 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-4 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg bg-tomato-500 px-5 py-2 text-xs font-semibold text-white hover:bg-tomato-600 disabled:opacity-50"
                >
                  {saving ? 'Saving...' : editingItem ? 'Save Changes' : 'Create Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
