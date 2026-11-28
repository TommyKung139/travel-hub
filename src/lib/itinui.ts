import type { Key } from '@/lib/i18n';
import type { ItinKind } from '@/lib/types';

// Small bits shared by the itinerary editor and the overview.

export const KIND_ICON: Record<ItinKind, string> = {
  place: '📍',
  meal: '🍽',
  transit: '🚆',
  hotel: '🏨',
  flight: '✈',
  free: '☕',
  other: '▫',
};
export const KIND_LABEL: Record<ItinKind, Key> = {
  place: 'ik.place',
  meal: 'ik.meal',
  transit: 'ik.transit',
  hotel: 'ik.hotel',
  flight: 'ik.flight',
  free: 'ik.free',
  other: 'ik.other',
};
export const MODE_ICON: Record<string, string> = { walk: '🚶', transit: '🚇', drive: '🚗' };
export const MODE_LABEL: Record<string, Key> = { walk: 'it.modeWalk', transit: 'it.modeTransit', drive: 'it.modeDrive' };

export function endTime(time: string, dur: number): string {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m || !dur) return '';
  const total = (Number(m[1]) * 60 + Number(m[2]) + dur) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
