'use client';

import { useState } from 'react';
import { useT } from '@/components/LanguageProvider';
import { dayEmbedUrl, dayMapUrl, summarizeDay, type Recommendation } from '@/lib/dayroute';
import { fmtMinutes } from '@/lib/format';
import { MODE_ICON } from '@/lib/itinui';
import type { Key } from '@/lib/i18n';
import type { ItinDay } from '@/lib/types';

const REC_KEY: Record<Recommendation, Key> = {
  walk: 'rt.walk',
  transit: 'rt.transit',
  drive: 'rt.drive',
  mixed: 'rt.mixed',
  none: 'rt.none',
};
const REC_ICON: Record<Recommendation, string> = { walk: '🚶', transit: '🚇', drive: '🚗', mixed: '🧭', none: '🧭' };
const MODE_NAME: Record<string, Key> = {
  walk: 'it.modeWalk',
  transit: 'it.modeTransit',
  drive: 'it.modeDrive',
  other: 'rt.other',
};

const EMBED_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY ?? '';

// One-line day summary (distance, travel time, recommended transport) plus the one-click Google map.
export default function DayRoute({ day, hotel, destination }: { day: ItinDay; hotel: string; destination: string }) {
  const { t, lang } = useT();
  const [open, setOpen] = useState(false);
  const s = summarizeDay(day);
  const map = dayMapUrl(day, hotel, destination, lang);
  const embed = open ? dayEmbedUrl(day, hotel, destination, lang, EMBED_KEY) : null;

  if (!map && s.minutes === 0) return null;

  return (
    <div className="route">
      <div className="route-strip">
        {s.minutes > 0 && (
          <>
            <span className="route-fact">
              <b>~{s.km}</b> km
            </span>
            <span className="route-fact">
              <b>~{fmtMinutes(s.minutes)}</b> {t('rt.onTheMove')}
            </span>
            <span className="route-rec">
              {REC_ICON[s.rec]} {t(REC_KEY[s.rec])}
            </span>
          </>
        )}
        {map && EMBED_KEY ? (
          <button type="button" className="btn small primary no-print" onClick={() => setOpen((o) => !o)}>
            🗺 {open ? t('rt.hideMap') : t('rt.showMap')}
          </button>
        ) : (
          map && (
            <a className="btn small primary no-print" href={map.url} target="_blank" rel="noopener noreferrer" title={t('rt.note')}>
              🗺 {t('rt.openMap')} ↗
            </a>
          )
        )}
      </div>

      {s.modes.length > 1 && (
        <div className="route-chips">
          {s.modes.map((m) => (
            <span className="route-chip" key={m.mode}>
              {MODE_ICON[m.mode] ?? '🧭'} {t(MODE_NAME[m.mode])} · {m.km} km · {fmtMinutes(m.minutes)}
            </span>
          ))}
        </div>
      )}

      {open && embed && (
        <div className="route-map">
          <iframe
            title={t('rt.mapTitle')}
            src={embed}
            loading="lazy"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
          <div className="small muted" style={{ marginTop: 6 }}>
            <a href={map?.url} target="_blank" rel="noopener noreferrer">
              {t('rt.openMap')} ↗
            </a>
          </div>
        </div>
      )}
      {open && map?.truncated && <div className="small muted">{t('rt.truncated')}</div>}
      {open && <div className="small muted">{t('rt.note')}</div>}
    </div>
  );
}
