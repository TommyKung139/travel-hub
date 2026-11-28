'use client';

import { useT } from '@/components/LanguageProvider';
import DayRoute from '@/components/trip/DayRoute';
import { fmtDate, fmtDay, fmtMinutes } from '@/lib/format';
import { summarizeDay } from '@/lib/dayroute';
import { directionsLink, mapsLink } from '@/lib/links';
import { endTime, KIND_ICON, KIND_LABEL, MODE_ICON, MODE_LABEL } from '@/lib/itinui';
import type { Hotel, Itinerary, Trip } from '@/lib/types';

// The finished, read-only look of the itinerary: one clean timeline per day.
export default function ItineraryOverview({
  plan,
  trip,
  hotelFor,
  onEdit,
  onRegenerate,
}: {
  plan: Itinerary;
  trip: Trip;
  hotelFor: (date: string) => Hotel | null;
  onEdit: () => void;
  onRegenerate: () => void;
}) {
  const { t, lang } = useT();

  const totals = plan.days.reduce(
    (a, d) => {
      const s = summarizeDay(d);
      return { stops: a.stops + d.items.filter((i) => i.kind === 'place').length, km: a.km + s.km };
    },
    { stops: 0, km: 0 }
  );

  return (
    <>
      <div className="card ov-head">
        <div className="spread" style={{ alignItems: 'flex-start' }}>
          <div>
            <h2 style={{ marginBottom: 2 }}>{t('it.title')}</h2>
            <div className="muted small">
              {trip.destination} · {fmtDate(trip.start_date)} → {fmtDate(trip.end_date)}
            </div>
          </div>
          <div className="row no-print">
            <button className="btn small" onClick={() => window.print()}>
              🖨 {t('ov.print')}
            </button>
            <button className="btn small" onClick={onRegenerate}>
              {t('it.regenerate')}
            </button>
            <button className="btn small primary" onClick={onEdit}>
              ✎ {t('ov.edit')}
            </button>
          </div>
        </div>

        <div className="ov-stats">
          <span>
            <b>{plan.days.length}</b> {t('ov.days')}
          </span>
          <span>
            <b>{totals.stops}</b> {t('ov.places')}
          </span>
          <span>
            <b>~{Math.round(totals.km)}</b> {t('ov.kmTravel')}
          </span>
        </div>

        {plan.summary && <p style={{ margin: '0.6rem 0 0' }}>{plan.summary}</p>}
        {plan.warnings.length > 0 && (
          <details className="ov-warn">
            <summary>
              ⚠ {t('ov.checkList')} ({plan.warnings.length})
            </summary>
            <ul className="small">
              {plan.warnings.map((w, n) => (
                <li key={n}>{w}</li>
              ))}
            </ul>
          </details>
        )}
        <div className="muted small" style={{ marginTop: '0.6rem' }}>
          {t('it.aiNote')}
        </div>
      </div>

      {plan.days.map((day, di) => {
        const hotel = hotelFor(day.date);
        const hotelQuery = hotel ? (hotel.address ? `${hotel.name} ${hotel.address}` : `${hotel.name} ${trip.destination}`) : '';
        const q = (title: string, address: string) => `${title} ${address || trip.destination}`;
        return (
          <section className="card ov-day" key={day.id}>
            <div className="ov-day-head">
              <div className="ov-daynum">
                <span>{t('it.day', { n: di + 1 })}</span>
                <b>{fmtDay(day.date)}</b>
              </div>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ margin: 0 }}>{day.title || t('it.day', { n: di + 1 })}</h3>
                {hotel && <div className="muted small">🏨 {hotel.name}</div>}
              </div>
            </div>

            <DayRoute day={day} hotel={hotelQuery} destination={trip.destination} />

            {day.items.length === 0 ? (
              <p className="muted">{t('it.noStops')}</p>
            ) : (
              <ol className="ov-line">
                {day.items.map((it, n) => {
                  const from = n === 0 ? hotelQuery : q(day.items[n - 1].title, day.items[n - 1].address);
                  const end = endTime(it.time, it.duration_min);
                  return (
                    <li key={it.id}>
                      {it.travel_min > 0 && from && (
                        <div className="ov-leg">
                          {MODE_ICON[it.travel_mode] ?? '🧭'} {it.travel_mode ? t(MODE_LABEL[it.travel_mode]) : t('it.travel')} ·{' '}
                          {fmtMinutes(it.travel_min)}
                          {it.distance_km > 0 ? ` · ${it.distance_km} km` : ''}
                          {n === 0 ? ` · ${t('it.fromHotel')}` : ''}
                          <a
                            className="no-print"
                            href={directionsLink(from, q(it.title, it.address), it.travel_mode || 'transit', lang)}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {' '}
                            {t('it.directions')}
                          </a>
                        </div>
                      )}
                      <div className="ov-stop">
                        <div className="ov-time">
                          {it.time || '–'}
                          {end && <small>{end}</small>}
                        </div>
                        <div className={`ov-dot k-${it.kind}`} title={t(KIND_LABEL[it.kind])}>
                          {KIND_ICON[it.kind]}
                        </div>
                        <div className="ov-body">
                          <div className="ov-title">{it.title}</div>
                          <div className="ov-meta">
                            {it.duration_min > 0 && <span>⏱ {fmtMinutes(it.duration_min)}</span>}
                            {it.address && (
                              <span>
                                {it.address}{' '}
                                <a className="no-print" href={mapsLink(q(it.title, it.address), lang)} target="_blank" rel="noopener noreferrer">
                                  {t('pl.map')}
                                </a>
                              </span>
                            )}
                          </div>
                          {it.notes && <div className="ov-notes">{it.notes}</div>}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
        );
      })}

      {plan.unscheduled.length > 0 && (
        <div className="card ov-unscheduled">
          <h3>{t('it.unTitle')}</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: '1.2rem' }}>
            {plan.unscheduled.map((u) => (
              <li key={u.id}>
                {u.title}
                {u.reason ? ` · ${u.reason}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
