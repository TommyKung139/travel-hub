import { NextResponse } from 'next/server';
import { verifyUser } from '@/lib/server-auth';
import { translateWith, type Key, type Lang } from '@/lib/i18n';
import type { ItinItem, ItinKind, ItinOutline, ItinSettings, TravelMode } from '@/lib/types';

// Builds a day-by-day plan with Google's Gemini API in two kinds of request, so that
// no single request has to write the whole trip inside the hosting time limit:
//   stage "outline": decide which saved place goes on which day (short answer)
//   stage "day":     write one day's stops with times, travel estimates and notes
// The browser sends the "day" requests one after another and assembles the plan.
// Travel times and distances are the model's estimates from its own knowledge of the
// city (no live maps), so the page labels them as estimates and links to Google Maps.

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MODELS = [
  process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  ...(process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.6-flash,gemini-3.5-flash-lite').split(','),
]
  .map((m) => m.trim())
  .filter((m, i, all) => m && all.indexOf(m) === i);

// Light brake on abuse (resets when the server instance restarts).
const buckets = new Map<string, number[]>();
function tooMany(key: string, limit: number): boolean {
  const now = Date.now();
  const recent = (buckets.get(key) ?? []).filter((t) => now - t < 3600_000);
  const over = recent.length >= limit;
  if (!over) recent.push(now);
  buckets.set(key, recent);
  return over;
}

type InPlace = {
  id: string;
  name: string;
  category: string | null;
  address: string | null;
  planned_date: string | null;
  notes: string | null;
  added_by_name: string | null;
};
type InHotel = { name: string; address: string | null; check_in: string | null; check_out: string | null };
type Body = {
  stage?: string;
  lang?: string;
  trip?: { name?: string; destination?: string; start_date?: string | null; end_date?: string | null };
  flights?: { flight_number: string; flight_date: string; origin: string | null; destination: string | null; airline: string | null }[];
  hotels?: InHotel[];
  places?: InPlace[];
  settings?: Partial<ItinSettings>;
  day?: { date?: string; title?: string; place_ids?: string[] };
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const KINDS: ItinKind[] = ['place', 'meal', 'transit', 'hotel', 'flight', 'free', 'other'];
const MODES: TravelMode[] = ['walk', 'transit', 'drive'];
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function datesBetween(a: string, b: string): string[] {
  const out: string[] = [];
  const d = new Date(`${a}T00:00:00Z`);
  const end = new Date(`${b}T00:00:00Z`);
  while (d <= end && out.length < 21) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
const weekday = (d: string) => WEEKDAY[new Date(`${d}T00:00:00Z`).getUTCDay()];

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v: unknown, lo: number, hi: number, dp = 0): number => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  const c = Math.min(hi, Math.max(lo, n));
  const f = 10 ** dp;
  return Math.round(c * f) / f;
};
const padTime = (v: unknown): string => {
  const m = TIME.exec(str(v, 8));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
};

/* eslint-disable @typescript-eslint/no-explicit-any */
function extractJson(text: string): any {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {
    // The model sometimes wraps JSON in a code fence or adds a sentence around it.
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
    throw new Error('no json');
  }
}

type GeminiResult = { ok: true; text: string } | { ok: false; key: Key; status: number; vars?: Record<string, string | number> };

// One Gemini call with retry and model fallback. Popular models sometimes answer 503
// "high demand" for a minute, so retry, then try the next model, within the time budget.
async function askGemini(apiKey: string, system: string, prompt: string, maxTokens: number): Promise<GeminiResult> {
  const deadline = Date.now() + 52_000;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let withThinking = true; // ask for light "thinking" so answers come back fast; dropped if a model rejects it
  let busy = false;
  let quota = false;
  let timedOut = false;
  let lastMsg = '';

  const bodyFor = (think: boolean) =>
    JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.4,
        maxOutputTokens: maxTokens,
        ...(think ? { thinkingConfig: { thinkingLevel: 'low' } } : {}),
      },
    });

  outer: for (const model of MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 6_000) {
        timedOut = true;
        break outer;
      }
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), left);
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: bodyFor(withThinking),
            signal: ctl.signal,
            cache: 'no-store',
          }
        ).finally(() => clearTimeout(timer));

        const json: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = String(json?.error?.message ?? `HTTP ${res.status}`);
          lastMsg = msg;
          if (res.status === 400 && /thinking/i.test(msg) && withThinking) {
            withThinking = false;
            attempt--; // same model again, without the thinking setting
            continue;
          }
          if (res.status === 400 && /api key/i.test(msg)) return { ok: false, key: 'srv.itinKey', status: 502 };
          if (res.status === 401 || res.status === 403) return { ok: false, key: 'srv.itinKey', status: 502 };
          if (res.status === 404) {
            if (model === MODELS[0]) lastMsg = `model "${model}" not found`;
            break; // that model name doesn't exist: try the next one
          }
          if (res.status === 429) {
            quota = true;
            break; // quota is per model, so try the next one
          }
          if (res.status >= 500) {
            busy = true;
            await sleep(1200 * (attempt + 1));
            continue;
          }
          return { ok: false, key: 'srv.itinFail', status: 502, vars: { msg: msg.slice(0, 200) } };
        }

        const cand = json?.candidates?.[0];
        const got = (cand?.content?.parts ?? [])
          .filter((p: any) => typeof p?.text === 'string' && !p?.thought)
          .map((p: any) => p.text)
          .join('');
        if (!got) {
          lastMsg = String(json?.promptFeedback?.blockReason ?? cand?.finishReason ?? 'empty');
          break;
        }
        if (cand?.finishReason === 'MAX_TOKENS') return { ok: false, key: 'srv.itinTooLong', status: 502 };
        return { ok: true, text: got };
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') {
          timedOut = true;
          break outer;
        }
        lastMsg = e instanceof Error ? e.message : 'network error';
        busy = true;
      }
    }
  }

  if (timedOut) return { ok: false, key: 'srv.itinTimeout', status: 504 };
  if (busy) return { ok: false, key: 'srv.itinBusy', status: 503 };
  if (quota) return { ok: false, key: 'srv.itinQuota', status: 429 };
  if (/not found/i.test(lastMsg)) return { ok: false, key: 'srv.itinModel', status: 502, vars: { model: MODELS[0] } };
  return { ok: false, key: 'srv.itinFail', status: 502, vars: { msg: lastMsg.slice(0, 200) } };
}

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    body = {};
  }
  const lang: Lang = body.lang === 'zh' ? 'zh' : 'en';
  const m = (key: Key, vars?: Record<string, string | number>) => translateWith(lang, key, vars);
  const fail = (key: Key, status: number, vars?: Record<string, string | number>) =>
    NextResponse.json({ error: m(key, vars) }, { status });

  const user = await verifyUser(req);
  if (!user) return fail('srv.signIn', 401);

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ configured: false, note: m('srv.geminiOff') });

  // ── inputs ──
  const trip = body.trip ?? {};
  const places = (body.places ?? []).slice(0, 80);
  const hotels = (body.hotels ?? []).slice(0, 10);
  const flights = (body.flights ?? []).slice(0, 12);
  const destination = str(trip.destination, 120);

  let dates: string[] = [];
  if (trip.start_date && trip.end_date && DATE.test(trip.start_date) && DATE.test(trip.end_date) && trip.start_date <= trip.end_date) {
    dates = datesBetween(trip.start_date, trip.end_date);
  }
  if (!destination || !dates.length) return fail('srv.itinBad', 400);
  if (!places.length) return fail('srv.itinNoPlaces', 400);

  const s: ItinSettings = {
    pace: body.settings?.pace === 'relaxed' || body.settings?.pace === 'packed' ? body.settings.pace : 'balanced',
    day_start: padTime(body.settings?.day_start) || '09:00',
    day_end: padTime(body.settings?.day_end) || '21:00',
    arrival_time: padTime(body.settings?.arrival_time),
    departure_time: padTime(body.settings?.departure_time),
    wishes: str(body.settings?.wishes, 800),
  };

  const system = [
    'You are an experienced local travel planner who builds realistic, well-paced day-by-day itineraries for a group of friends.',
    'Respond with one JSON object only. No markdown.',
    lang === 'zh'
      ? 'Write every title, note, summary and warning in Traditional Chinese as used in Taiwan. Keep proper names of places in their local form, adding the common Traditional Chinese name where one exists.'
      : 'Write every title, note, summary and warning in English.',
  ].join(' ');

  const placeLine = (p: InPlace, code: string) =>
    '- ' +
    [
      `[${code}] ${str(p.name, 120)}`,
      p.category ? `category: ${str(p.category, 40)}` : '',
      p.address ? `address: ${str(p.address, 200)}` : '',
      p.planned_date ? `MUST be on ${p.planned_date}` : '',
      p.notes ? `notes: ${str(p.notes, 300)}` : '',
      p.added_by_name ? `suggested by ${str(p.added_by_name, 40)}` : '',
    ]
      .filter(Boolean)
      .join(' | ');

  const hotelLines = hotels.length
    ? hotels
        .map((h) => `- ${h.name}${h.address ? `, ${h.address}` : ''} (check-in ${h.check_in ?? '?'}, check-out ${h.check_out ?? '?'})`)
        .join('\n')
    : '- (none entered: assume a central hotel and say so in warnings)';
  const flightLines = flights.length
    ? flights.map((f) => `- ${f.flight_date}: ${f.airline ?? ''} ${f.flight_number} ${f.origin ?? '?'} -> ${f.destination ?? '?'}`).join('\n')
    : '- (none entered)';

  const stage = body.stage === 'day' ? 'day' : 'outline';

  // ════════════ stage 1: which place on which day ════════════
  if (stage === 'outline') {
    if (tooMany(`plan:${user.uid}`, 12)) return fail('srv.itinRate', 429);

    const dayLines = dates.map((d, i) => `Day ${i + 1}: ${d} (${weekday(d)})`).join('\n');
    const placeLines = places.map((p, i) => placeLine(p, `P${i + 1}`)).join('\n');
    const prompt = `Decide which day each place should be visited. Do NOT write times or details yet.

DESTINATION: ${destination}
DAYS (the "date" field in your answer must be one of these):
${dayLines}

FLIGHTS ALREADY BOOKED:
${flightLines}
${s.arrival_time ? `Day 1: lands about ${s.arrival_time}, so little time is left that day.` : 'Day 1: arrival time unknown, keep it light.'}
${s.departure_time ? `Last day: flight home leaves about ${s.departure_time}, so little time is left that day.` : 'Last day: departure time unknown, keep it light.'}

HOTELS ALREADY BOOKED:
${hotelLines}

PLACES THE GROUP WANTS TO GO:
${placeLines}

PREFERENCES
- Pace: ${s.pace} (relaxed = 2-3 main places a day, balanced = 3-4, packed = 5-6).
${s.wishes ? `- Extra wishes from the group: ${s.wishes}` : ''}

RULES
1. Try to use every place. Put places that are close together on the same day to avoid backtracking, and list each day's places in a sensible visiting order that starts and ends near the hotel.
2. If a place says "MUST be on <date>", put it on that date.
3. Keep day 1 and the last day lighter. Consider opening hours and usual closing days for each weekday.
4. If a place can't reasonably fit, leave it out and list it in "unscheduled" with a short reason.
5. Give each day a short theme as its title.

JSON SHAPE
{
  "summary": "two or three sentences about the overall plan",
  "warnings": ["things worth double-checking, e.g. reservations or closures"],
  "days": [ { "date": "YYYY-MM-DD", "title": "theme", "place_refs": ["P3", "P1"] } ],
  "unscheduled": [ { "place_ref": "P7", "reason": "..." } ]
}
Return all ${dates.length} days, in order.`;

    const r = await askGemini(apiKey, system, prompt, 8192);
    if (!r.ok) return fail(r.key, r.status, r.vars);
    let raw: any;
    try {
      raw = extractJson(r.text);
    } catch {
      return fail('srv.itinParse', 502);
    }

    const byRef = new Map<string, InPlace>();
    places.forEach((p, i) => byRef.set(`P${i + 1}`, p));
    const placed = new Set<string>();
    const rawDays: any[] = Array.isArray(raw?.days) ? raw.days : [];
    const days = dates.map((date, idx) => {
      const src = rawDays.find((d) => str(d?.date, 10) === date) ?? rawDays[idx] ?? {};
      const ids: string[] = [];
      for (const r0 of Array.isArray(src.place_refs) ? src.place_refs : []) {
        const ref = str(r0, 6).toUpperCase();
        const p = byRef.get(ref);
        if (p && !placed.has(p.id)) {
          placed.add(p.id);
          ids.push(p.id);
        }
      }
      return { date, title: str(src.title, 120), place_ids: ids };
    });

    // A place with a fixed date always goes on that date, whatever the model decided.
    for (const p of places) {
      const want = p.planned_date && days.find((d) => d.date === p.planned_date);
      if (!want || want.place_ids.includes(p.id)) continue;
      for (const d of days) d.place_ids = d.place_ids.filter((id) => id !== p.id);
      want.place_ids.push(p.id);
      placed.add(p.id);
    }

    const reasons = new Map<string, string>();
    for (const u of Array.isArray(raw?.unscheduled) ? raw.unscheduled : []) {
      reasons.set(str(u?.place_ref, 6).toUpperCase(), str(u?.reason, 300));
    }
    const unscheduled = places
      .map((p, i) => ({ p, ref: `P${i + 1}` }))
      .filter(({ p }) => !days.some((d) => d.place_ids.includes(p.id)))
      .map(({ p, ref }) => ({ place_id: p.id, reason: reasons.get(ref) ?? '' }));

    const outline: ItinOutline = {
      summary: str(raw?.summary, 1200),
      warnings: (Array.isArray(raw?.warnings) ? raw.warnings : []).map((w: unknown) => str(w, 400)).filter(Boolean).slice(0, 12),
      days,
      unscheduled,
    };
    return NextResponse.json({ configured: true, outline, settings: s });
  }

  // ════════════ stage 2: one day in detail ════════════
  if (tooMany(`day:${user.uid}`, 300)) return fail('srv.itinRate', 429);

  const date = str(body.day?.date, 10);
  const idx = dates.indexOf(date);
  if (idx < 0) return fail('srv.itinBad', 400);
  const ids = Array.isArray(body.day?.place_ids) ? body.day!.place_ids! : [];
  const dayPlaces = ids.map((id) => places.find((p) => p.id === id)).filter((p): p is InPlace => !!p);
  const refs = new Map<string, InPlace>();
  dayPlaces.forEach((p, i) => refs.set(`P${i + 1}`, p));

  const hotel =
    hotels.find((h) => h.check_in && h.check_out && h.check_in <= date && date < h.check_out) ??
    [...hotels].reverse().find((h) => h.check_in && h.check_in <= date) ??
    hotels[0] ??
    null;
  const isFirst = idx === 0;
  const isLast = idx === dates.length - 1;
  const hotelLine = hotel
    ? `${hotel.name}${hotel.address ? `, ${hotel.address}` : ''}`
    : '(none entered: assume a central hotel and mention it in the notes of the first stop)';

  const dayFlights = flights.filter((f) => f.flight_date === date);
  const special = [
    isFirst
      ? s.arrival_time
        ? `This is day 1. The flight lands about ${s.arrival_time}: allow time for immigration, baggage and getting to the hotel, then start sightseeing only if time remains.`
        : 'This is day 1. Arrival time is unknown: keep the day light and flexible, starting with getting to the hotel.'
      : '',
    isLast
      ? s.departure_time
        ? `This is the last day. The flight home leaves about ${s.departure_time}: be at the airport 2.5 hours before an international flight, and leave the hotel in time for the transfer. Include the check-out and a "flight" stop for the airport transfer.`
        : 'This is the last day. Departure time is unknown: keep it light, finish by early afternoon, and add check-out as a hotel stop.'
      : '',
    dayFlights.length ? `Flights on this date: ${dayFlights.map((f) => `${f.flight_number} ${f.origin ?? '?'}->${f.destination ?? '?'}`).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const dayPrompt = `Write the detailed schedule for ONE day of a trip.

DESTINATION: ${destination}
DATE: ${date} (${weekday(date)}), day ${idx + 1} of ${dates.length}${body.day?.title ? `, theme: ${str(body.day.title, 120)}` : ''}
HOTEL THIS DAY: ${hotelLine}
${special}

PLACES TO VISIT TODAY (use the [P#] code in place_ref; keep this order unless another order clearly saves travel time):
${dayPlaces.length ? dayPlaces.map((p, i) => placeLine(p, `P${i + 1}`)).join('\n') : '- (none: plan a relaxed day of local exploring near the hotel, kind "free" or "meal")'}

PREFERENCES
- Pace: ${s.pace}. The day starts around ${s.day_start} and ends around ${s.day_end}.
${s.wishes ? `- Extra wishes from the group: ${s.wishes}` : ''}

RULES
1. Use every place listed. Think about opening hours, usual closing days, typical visit length and queue times; if unsure whether something is open on this weekday, say so in that stop's notes. Put sunrise/sunset-dependent places at suitable times.
2. Add lunch and dinner as separate stops (kind "meal") near the route, suggesting a type of food or a well-known local spot nearby.
3. For every stop, "travel_min" and "distance_km" are the realistic door-to-door travel time and distance from the previous stop; for the first stop of the day they are from the hotel. Use the mode people actually use there ("walk" under about 1 km, otherwise usually "transit" where rail is good, "drive" for rural spots).
4. Do not invent extra attractions; only meals and light fillers (kind "free") besides the listed places.
5. Times are 24-hour "HH:MM". Start time + duration + the next stop's travel time must not overlap the next stop.
6. Keep each note under 25 words.

JSON SHAPE
{
  "items": [
    {
      "time": "HH:MM",
      "title": "name of the stop",
      "kind": "place | meal | transit | hotel | flight | free | other",
      "place_ref": "P1 or empty string",
      "address": "street address or area if known, else empty",
      "duration_min": 90,
      "travel_min": 12,
      "travel_mode": "walk | transit | drive",
      "distance_km": 0.9,
      "notes": "short tip"
    }
  ]
}`;

  const r = await askGemini(apiKey, system, dayPrompt, 8192);
  if (!r.ok) return fail(r.key, r.status, r.vars);
  let raw: any;
  try {
    raw = extractJson(r.text);
  } catch {
    return fail('srv.itinParse', 502);
  }

  let seq = 0;
  const nid = () => `i${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const items: ItinItem[] = (Array.isArray(raw?.items) ? raw.items : []).slice(0, 30).map((it: any) => {
    const place = refs.get(str(it?.place_ref, 6).toUpperCase()) ?? null;
    const kind = KINDS.includes(it?.kind) ? (it.kind as ItinKind) : place ? 'place' : 'other';
    const mode = MODES.includes(it?.travel_mode) ? (it.travel_mode as TravelMode) : '';
    return {
      id: nid(),
      time: padTime(it?.time),
      title: str(it?.title, 160) || (place ? place.name : ''),
      kind,
      place_id: place ? place.id : null,
      address: str(it?.address, 240) || (place?.address ?? ''),
      duration_min: num(it?.duration_min, 0, 720),
      travel_min: num(it?.travel_min, 0, 360),
      travel_mode: mode,
      distance_km: num(it?.distance_km, 0, 500, 1),
      notes: str(it?.notes, 600),
    };
  });

  const kept = items.filter((i) => i.title);
  // Any place the model dropped from this day is reported back so the page can list it as unscheduled.
  const used = new Set(kept.map((i) => i.place_id).filter(Boolean));
  const missing = dayPlaces.filter((p) => !used.has(p.id)).map((p) => p.id);
  return NextResponse.json({ configured: true, items: kept, missing });
}
