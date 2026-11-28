import type { Lang } from '@/lib/i18n';
import type { ItinDay, ItinItem } from '@/lib/types';

// Numbers and Google Maps links for one day of the itinerary.
// Distances and times are the planner's estimates (see the Itinerary tab note).

export type LegMode = 'walk' | 'transit' | 'drive' | 'other';
export type Recommendation = 'walk' | 'transit' | 'drive' | 'mixed' | 'none';

export type DaySummary = {
  stops: number;
  km: number;
  minutes: number;
  modes: { mode: LegMode; km: number; minutes: number }[]; // biggest first
  rec: Recommendation;
};

export function summarizeDay(day: ItinDay): DaySummary {
  const acc = new Map<LegMode, { km: number; minutes: number }>();
  let km = 0;
  let minutes = 0;
  for (const it of day.items) {
    if (!(it.travel_min > 0 || it.distance_km > 0)) continue;
    const mode: LegMode = it.travel_mode || 'other';
    const cur = acc.get(mode) ?? { km: 0, minutes: 0 };
    cur.km += it.distance_km;
    cur.minutes += it.travel_min;
    acc.set(mode, cur);
    km += it.distance_km;
    minutes += it.travel_min;
  }
  const modes = [...acc.entries()]
    .map(([mode, v]) => ({ mode, km: Math.round(v.km * 10) / 10, minutes: Math.round(v.minutes) }))
    .sort((a, b) => b.minutes - a.minutes);

  let rec: Recommendation = 'none';
  const known = modes.filter((m) => m.mode !== 'other');
  if (known.length && minutes > 0) {
    const top = known[0];
    rec = top.minutes / minutes >= 0.6 ? (top.mode as Recommendation) : 'mixed';
  } else if (minutes > 0) {
    rec = 'mixed';
  }
  return { stops: day.items.length, km: Math.round(km * 10) / 10, minutes: Math.round(minutes), modes, rec };
}

// Stops worth pinning on a map: real places, or anything that has an address.
export function mappableStops(day: ItinDay, destination: string): string[] {
  const out: string[] = [];
  for (const it of day.items as ItinItem[]) {
    const real = it.kind === 'place' || (!!it.address && ['meal', 'free', 'other'].includes(it.kind));
    if (!real || !it.title) continue;
    out.push(`${it.title} ${it.address || destination}`.trim());
  }
  return out;
}

const enc = encodeURIComponent;

// Google's multi-stop routes work for walking and driving, not for transit.
function overviewMode(day: ItinDay, s: DaySummary): 'walking' | 'driving' {
  const allWalk = day.items.every((i) => !i.travel_mode || i.travel_mode === 'walk');
  return allWalk || (s.km > 0 && s.km <= 3) ? 'walking' : 'driving';
}

type Route = { origin: string; destination: string; waypoints: string[]; mode: 'walking' | 'driving'; truncated: boolean };

// Hotel -> every stop in order -> back to the hotel (or, with no hotel, first stop -> last stop).
export function buildRoute(day: ItinDay, hotel: string, destination: string, maxWaypoints: number): Route | null {
  const stops = mappableStops(day, destination);
  if (!stops.length) return null;
  const mode = overviewMode(day, summarizeDay(day));
  let origin: string;
  let dest: string;
  let waypoints: string[];
  if (hotel) {
    origin = hotel;
    dest = hotel;
    waypoints = stops;
  } else if (stops.length === 1) {
    origin = stops[0];
    dest = stops[0];
    waypoints = [];
  } else {
    origin = stops[0];
    dest = stops[stops.length - 1];
    waypoints = stops.slice(1, -1);
  }
  const truncated = waypoints.length > maxWaypoints;
  return { origin, destination: dest, waypoints: waypoints.slice(0, maxWaypoints), mode, truncated };
}

// One click: opens Google Maps with the whole day's route (the URL API allows 9 waypoints and 2,048 characters).
export function dayMapUrl(day: ItinDay, hotel: string, destination: string, lang: Lang): { url: string; truncated: boolean } | null {
  const r = buildRoute(day, hotel, destination, 9);
  if (!r) return null;
  let wp = r.waypoints;
  let truncated = r.truncated;
  const make = () =>
    `https://www.google.com/maps/dir/?api=1&origin=${enc(r.origin)}&destination=${enc(r.destination)}` +
    (wp.length ? `&waypoints=${wp.map(enc).join('%7C')}` : '') +
    `&travelmode=${r.mode}${lang === 'zh' ? '&hl=zh-TW' : ''}`;
  let url = make();
  while (url.length > 2000 && wp.length) {
    wp = wp.slice(0, -1);
    truncated = true;
    url = make();
  }
  return { url, truncated };
}

// Inline map (Google Maps Embed API; needs NEXT_PUBLIC_GOOGLE_MAPS_KEY, allows 20 waypoints).
export function dayEmbedUrl(day: ItinDay, hotel: string, destination: string, lang: Lang, key: string): string | null {
  const r = buildRoute(day, hotel, destination, 20);
  if (!r || !key) return null;
  return (
    `https://www.google.com/maps/embed/v1/directions?key=${enc(key)}&origin=${enc(r.origin)}&destination=${enc(r.destination)}` +
    (r.waypoints.length ? `&waypoints=${r.waypoints.map(enc).join('%7C')}` : '') +
    `&mode=${r.mode}&language=${lang === 'zh' ? 'zh-TW' : 'en'}`
  );
}
