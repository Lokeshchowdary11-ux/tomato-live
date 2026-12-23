export type LeafletLifecycleTarget = {
  _mapPane?: HTMLElement | object;
  _loaded?: boolean;
  _animatingZoom?: boolean;
  _onZoomTransitionEnd?: (...args: unknown[]) => void;
  stop: () => unknown;
  off: () => unknown;
  remove: () => unknown;
};

/**
 * Guards Leaflet's internal _onZoomTransitionEnd callback against firing after unmount/remove(),
 * which otherwise throws "Cannot read properties of undefined (reading '_leaflet_pos')".
 */
export function bindSafeZoomTransition(
  map: LeafletLifecycleTarget,
  isDisposed: () => boolean
): void {
  const original = map._onZoomTransitionEnd?.bind(map);
  if (!original) return;
  map._onZoomTransitionEnd = (...args: unknown[]) => {
    if (isDisposed() || !map._mapPane || !map._loaded) return;
    original(...args);
  };
}

/**
 * Safely tears down a Leaflet map instance once, halting animations and removing listeners
 * before destroying internal panes so React StrictMode double-unmount cannot leak or throw.
 */
export function disposeLeafletMap(
  map: LeafletLifecycleTarget | null | undefined,
  state: { disposed: boolean }
): void {
  if (!map || state.disposed) return;
  state.disposed = true;
  map._animatingZoom = false;
  map._loaded = false;
  try {
    map.stop();
  } catch {
    // Ignore stop errors if pane was already torn down
  }
  try {
    map.off();
  } catch {
    // Ignore listener detach errors
  }
  try {
    map.remove();
  } catch {
    // Ignore repeated remove calls
  }
}
