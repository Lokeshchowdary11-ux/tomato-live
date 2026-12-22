import { useEffect, useRef } from 'react';
import L from 'leaflet';

export interface MapPin {
  id: string;
  lat: number;
  lng: number;
  kind: 'restaurant' | 'rider' | 'customer';
  label: string;
  detail?: string;
}

interface LiveMapProps {
  center: [number, number];
  zoom?: number;
  pins: MapPin[];
  orderStatus?: string;
  className?: string;
  onMapClick?: (lat: number, lng: number) => void;
}

function createPinIcon(kind: MapPin['kind']) {
  const color =
    kind === 'rider'
      ? '#e53935'
      : kind === 'restaurant'
      ? '#171717'
      : '#2563eb';
  const symbol = kind === 'rider' ? 'R' : kind === 'restaurant' ? 'K' : 'C';
  return L.divIcon({
    className: 'tomato-map-pin',
    html: `<div style="width:28px;height:28px;border-radius:9999px;background:${color};color:#fff;border:2px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,0.28);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;font-family:var(--font-display)">${symbol}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
    popupAnchor: [0, -14],
  });
}

export function LiveMap({ center, zoom = 13, pins, orderStatus, className = 'h-80 w-full', onMapClick }: LiveMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markersRef = useRef<L.LayerGroup | null>(null);
  const routeLineRef = useRef<L.Polyline | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center,
      zoom,
      zoomControl: true,
    });

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(map);

    markersRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    if (onMapClick) {
      map.on('click', (evt) => {
        onMapClick(Number(evt.latlng.lat.toFixed(6)), Number(evt.latlng.lng.toFixed(6)));
      });
    }

    return () => {
      map.remove();
      mapRef.current = null;
      markersRef.current = null;
      routeLineRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layer = markersRef.current;
    if (!map || !layer) return;

    layer.clearLayers();
    if (routeLineRef.current) {
      routeLineRef.current.remove();
      routeLineRef.current = null;
    }

    const validPins = pins.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    const latLngs: Array<[number, number]> = [];

    for (const pin of validPins) {
      const marker = L.marker([pin.lat, pin.lng], {
        icon: createPinIcon(pin.kind),
      });
      const safeLabel = pin.label.replace(/[<>&"']/g, '');
      const safeDetail = (pin.detail || '').replace(/[<>&"']/g, '');
      marker.bindPopup(
        `<div style="font-size:12px;line-height:1.4"><strong>${safeLabel}</strong>${
          safeDetail ? `<div style="color:#525252;margin-top:2px">${safeDetail}</div>` : ''
        }</div>`
      );
      marker.addTo(layer);
      latLngs.push([pin.lat, pin.lng]);
    }

    // Draw connecting route segment strictly matching order lifecycle state
    const restaurants = validPins.filter((p) => p.kind === 'restaurant');
    const customers = validPins.filter((p) => p.kind === 'customer');
    const riders = validPins.filter((p) => p.kind === 'rider');
    const isTerminal = orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED';

    if (!isTerminal && customers.length === 1) {
      let points: Array<[number, number]> = [];
      if (orderStatus === 'PICKED_UP' && riders.length === 1) {
        points = [
          [riders[0].lat, riders[0].lng],
          [customers[0].lat, customers[0].lng],
        ];
      } else if (restaurants.length === 1) {
        points =
          riders.length === 1
            ? [
                [riders[0].lat, riders[0].lng],
                [restaurants[0].lat, restaurants[0].lng],
                [customers[0].lat, customers[0].lng],
              ]
            : [
                [restaurants[0].lat, restaurants[0].lng],
                [customers[0].lat, customers[0].lng],
              ];
      }
      if (points.length >= 2) {
        routeLineRef.current = L.polyline(points, {
          color: '#e53935',
          weight: 3,
          dashArray: '6 8',
          opacity: 0.75,
        }).addTo(map);
      }
    }

    if (latLngs.length >= 2) {
      const bounds = L.latLngBounds(latLngs);
      map.fitBounds(bounds, { padding: [36, 36], maxZoom: 15 });
    } else if (latLngs.length === 1) {
      map.setView(latLngs[0], zoom);
    }
  }, [pins, zoom, orderStatus]);

  return (
    <div
      ref={containerRef}
      className={`overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-900 ${className}`}
    />
  );
}
