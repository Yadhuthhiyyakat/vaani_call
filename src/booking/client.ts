import { getDubaiNow, validateBookingWindow } from './dates.js';
import { SPORTS_CATALOGUE } from './prompt.js';

export interface SportItem {
  activity_id: number;
  name: string;
}

export interface BootstrapData {
  languages: string[];
  sports: SportItem[];
  keyterms?: string[];
  caller: {
    phone: string;
    user_id: string;
    member_id: string;
    member_name?: string | null;
    email_id: string;
    preferred_language?: string | null;
  };
}

export interface SessionConfig {
  token: string;
  userId: string;
  memberId: string;
  emailId: string;
  gsm: string;
  baseUrl: string;
  memberName?: string;
  preferredLanguage?: string | null;
}

export interface AvailableSlot {
  slot_id: number;
  slot_name: string;
  from_time: string;
}

export interface CourtAvailability {
  court_id: number;
  court_name: string;
  available_slots: AvailableSlot[];
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const SPORTS_TTL_MS = 5 * 60_000;
const SLOTS_TTL_MS = 60_000;

/**
 * Shared India Club booking client with built-in Demo Mock Mode and Live API Mode.
 * Enforces the 15-day Dubai booking window and pre-booking court_id/slot_id cross-check.
 */
export class IndiaClubClient {
  private readonly mockMode: boolean;
  private readonly session: SessionConfig;
  private readonly cache = new Map<string, CacheEntry<unknown>>();
  // Used in mock mode to demonstrate the one-active-booking-per-sport rule
  private readonly mockBookings = new Map<string, { court: string; time: string; ref: string }>();

  constructor(session: SessionConfig, mockMode: boolean) {
    this.session = session;
    this.mockMode = mockMode;
  }

  private getCached<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  private setCached<T>(key: string, value: T, ttlMs: number): void {
    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  private assertSessionPresent(): string | null {
    if (this.mockMode) return null;
    if (!this.session.token) {
      return 'Your club session token is missing or expired. Please ask the member to re-authenticate from the India Club app.';
    }
    return null;
  }

  private async apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${this.session.baseUrl.replace(/\/$/, '')}${path}`;
    const res = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `session_id=${this.session.token}`,
        Authorization: `Bearer ${this.session.token}`,
        ...(init?.headers ?? {}),
      },
    });

    const text = await res.text();
    if (
      text.includes('<html') ||
      text.toLowerCase().includes('login') ||
      text.includes('AttributeError')
    ) {
      throw new Error('SESSION_EXPIRED');
    }

    if (!res.ok) {
      throw new Error(`India Club API HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    return JSON.parse(text) as T;
  }

  async saveCallerLanguage(
    language: string,
  ): Promise<{ saved: boolean; language?: string; error?: string }> {
    if (this.mockMode) {
      return { saved: true, language };
    }
    const authErr = this.assertSessionPresent();
    if (authErr) return { saved: false, error: authErr };

    try {
      const res = await this.apiRequest<{ saved: boolean; language?: string }>(
        '/api/caller/language',
        {
          method: 'POST',
          body: JSON.stringify({ phone: this.session.gsm, language }),
        },
      );
      this.session.preferredLanguage = res.language ?? language;
      return res;
    } catch (err) {
      return {
        saved: false,
        error: err instanceof Error ? err.message : 'Failed to save language preference',
      };
    }
  }

  async getSports(): Promise<{ sports: typeof SPORTS_CATALOGUE | unknown[] }> {
    const authErr = this.assertSessionPresent();
    if (authErr) throw new Error(authErr);

    const cacheKey = `${this.session.memberId}:sports`;
    const cached = this.getCached<unknown[]>(cacheKey);
    if (cached) return { sports: cached };

    if (this.mockMode) {
      const list = [...SPORTS_CATALOGUE];
      this.setCached(cacheKey, list, SPORTS_TTL_MS);
      return { sports: list };
    }

    const raw = await this.apiRequest<{ data?: unknown[] } | unknown[]>('/api/get_sports');
    const sports = Array.isArray(raw) ? raw : (raw.data ?? []);
    this.setCached(cacheKey, sports, SPORTS_TTL_MS);
    return { sports };
  }

  async getAvailableSlotsForActivity(
    activityId: number,
    rawDate: string,
  ): Promise<{ date: string; courts: CourtAvailability[] } | { error: string }> {
    const authErr = this.assertSessionPresent();
    if (authErr) return { error: authErr };

    const check = validateBookingWindow(rawDate);
    if (!check.ok) return { error: check.error };

    const cacheKey = `${this.session.memberId}:activity:${activityId}:${check.date}`;
    const cached = this.getCached<CourtAvailability[]>(cacheKey);
    if (cached) return { date: check.date, courts: cached };

    if (this.mockMode) {
      const courts = buildMockCourtsForActivity(activityId);
      this.setCached(cacheKey, courts, SLOTS_TTL_MS);
      return { date: check.date, courts };
    }

    const qs = new URLSearchParams({
      activity_id: String(activityId),
      booking_date: check.date,
    });
    if (this.session.userId) qs.set('user', this.session.userId);

    const raw = await this.apiRequest<{ data?: CourtAvailability[] } | CourtAvailability[]>(
      `/api/get_available_slots_for_activity?${qs.toString()}`,
    );
    const courts = Array.isArray(raw) ? raw : (raw.data ?? []);
    this.setCached(cacheKey, courts, SLOTS_TTL_MS);
    return { date: check.date, courts };
  }

  async getAvailableSlotsForCourt(
    courtId: number,
    rawDate: string,
  ): Promise<{ date: string; courts: CourtAvailability[] } | { error: string }> {
    const authErr = this.assertSessionPresent();
    if (authErr) return { error: authErr };

    const check = validateBookingWindow(rawDate);
    if (!check.ok) return { error: check.error };

    const cacheKey = `${this.session.memberId}:court:${courtId}:${check.date}`;
    const cached = this.getCached<CourtAvailability[]>(cacheKey);
    if (cached) return { date: check.date, courts: cached };

    if (this.mockMode) {
      const courts = buildMockCourtsForCourt(courtId);
      this.setCached(cacheKey, courts, SLOTS_TTL_MS);
      return { date: check.date, courts };
    }

    const qs = new URLSearchParams({
      court_id: String(courtId),
      booking_date: check.date,
    });
    const raw = await this.apiRequest<{ data?: CourtAvailability[] } | CourtAvailability[]>(
      `/api/get_available_slots_for_court?${qs.toString()}`,
    );
    const courts = Array.isArray(raw) ? raw : (raw.data ?? []);
    this.setCached(cacheKey, courts, SLOTS_TTL_MS);
    return { date: check.date, courts };
  }

  async createBooking(params: {
    activity: number;
    court_id: number;
    slot_id: number;
    date_from: string;
    court_name?: string;
  }): Promise<{
    confirmed: boolean;
    reference?: string;
    court_name?: string;
    time?: string;
    date?: string;
    error?: string;
  }> {
    const authErr = this.assertSessionPresent();
    if (authErr) return { confirmed: false, error: authErr };

    if (!this.session.userId || !this.session.memberId) {
      return {
        confirmed: false,
        error: 'Member identity could not be verified for this call.',
      };
    }

    const check = validateBookingWindow(params.date_from);
    if (!check.ok) return { confirmed: false, error: check.error };

    // Bypass cache and re-fetch live availability to verify court_id belongs to activity and slot_id is free
    this.cache.delete(`${this.session.memberId}:activity:${params.activity}:${check.date}`);
    const availability = await this.getAvailableSlotsForActivity(params.activity, check.date);
    if ('error' in availability) {
      return { confirmed: false, error: availability.error };
    }

    const court = availability.courts.find((c) => c.court_id === params.court_id);
    if (!court) {
      return {
        confirmed: false,
        error: `Court ${params.court_id} does not belong to sport ${params.activity} or has no open slots on ${check.date}. Re-check availability and offer an alternative.`,
      };
    }

    if (params.court_name) {
      const expected = params.court_name.trim().toLowerCase();
      const actual = court.court_name.trim().toLowerCase();
      if (!actual.includes(expected) && !expected.includes(actual)) {
        return {
          confirmed: false,
          error: `Court ID ${params.court_id} is "${court.court_name}", which does not match "${params.court_name}". Look up the exact court_id for "${params.court_name}" and confirm with the caller before booking.`,
        };
      }
    }

    const slot = court.available_slots.find((s) => s.slot_id === params.slot_id);
    if (!slot) {
      return {
        confirmed: false,
        error: `That slot is no longer available on ${court.court_name} for ${check.date}. Re-check availability and offer another slot.`,
      };
    }

    if (this.mockMode) {
      const sportKey = `${this.session.memberId}:${params.activity}`;
      const existing = this.mockBookings.get(sportKey);
      if (existing) {
        return {
          confirmed: false,
          error: `Only one active booking per sport is allowed. You already have ${existing.court} at ${existing.time} (ref ${existing.ref}).`,
        };
      }

      const ref = `IC-DEMO-${Math.floor(100000 + Math.random() * 900000)}`;
      this.mockBookings.set(sportKey, {
        court: court.court_name,
        time: slot.from_time,
        ref,
      });
      this.clearMemberCache();
      return {
        confirmed: true,
        reference: ref,
        court_name: court.court_name,
        time: slot.from_time,
        date: check.date,
      };
    }

    const payload = {
      user_id: this.session.userId,
      member_id: this.session.memberId,
      email_id: this.session.emailId,
      gsm: this.session.gsm,
      activity: params.activity,
      court_id: params.court_id,
      slot_id: params.slot_id,
      date_from: check.date,
      booking_date: getDubaiNow().dateStr,
      gender: 'male',
      no_of_members: 1,
      no_of_guests: 0,
      is_bot: true,
    };

    const result = await this.apiRequest<{
      status?: boolean | string;
      booking_id?: string | number;
      reference?: string;
      message?: string;
    }>('/api/create_booking', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    this.clearMemberCache();

    const confirmed =
      result.status === true ||
      result.status === 'success' ||
      Boolean(result.booking_id || result.reference);

    if (!confirmed) {
      return {
        confirmed: false,
        error: result.message || 'The booking API declined the booking. Re-check availability and offer alternatives.',
      };
    }

    return {
      confirmed: true,
      reference: String(result.reference ?? result.booking_id ?? 'CONFIRMED'),
      court_name: court.court_name,
      time: slot.from_time,
      date: check.date,
    };
  }

  async cancelBooking(
    reference: string,
  ): Promise<{ cancelled: boolean; reference?: string; error?: string }> {
    const cleanRef = reference.trim();
    if (!cleanRef) return { cancelled: false, error: 'Booking reference is required.' };

    if (this.mockMode) {
      for (const [key, val] of this.mockBookings.entries()) {
        if (val.ref.toLowerCase() === cleanRef.toLowerCase()) {
          this.mockBookings.delete(key);
          this.clearMemberCache();
          return { cancelled: true, reference: val.ref };
        }
      }
      return { cancelled: false, error: `No active booking found for ${cleanRef}.` };
    }

    const authErr = this.assertSessionPresent();
    if (authErr) return { cancelled: false, error: authErr };

    try {
      const res = await this.apiRequest<{ cancelled: boolean; reference?: string }>(
        `/api/bookings/${encodeURIComponent(cleanRef)}`,
        { method: 'DELETE' },
      );
      this.clearMemberCache();
      return res;
    } catch (err) {
      return {
        cancelled: false,
        error: err instanceof Error ? err.message : 'Could not cancel booking.',
      };
    }
  }

  private clearMemberCache(): void {
    const prefix = `${this.session.memberId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }
}

function buildMockCourtsForActivity(activityId: number): CourtAvailability[] {
  const sport = SPORTS_CATALOGUE.find((s) => s.activity_id === activityId);
  const label = sport?.name ?? `Sport ${activityId}`;
  const baseId = activityId * 10;

  return [
    {
      court_id: baseId + 1,
      court_name: `${label} Court 1`,
      available_slots: [
        { slot_id: 101, slot_name: '17:00 - 18:00', from_time: '17:00' },
        { slot_id: 102, slot_name: '18:00 - 19:00', from_time: '18:00' },
        { slot_id: 103, slot_name: '19:00 - 20:00', from_time: '19:00' },
      ],
    },
    {
      court_id: baseId + 2,
      court_name: `${label} Court 2`,
      available_slots: [
        { slot_id: 102, slot_name: '18:00 - 19:00', from_time: '18:00' },
        { slot_id: 104, slot_name: '20:00 - 21:00', from_time: '20:00' },
      ],
    },
  ];
}

function buildMockCourtsForCourt(courtId: number): CourtAvailability[] {
  const activityId = Math.floor(courtId / 10);
  const courts = buildMockCourtsForActivity(activityId);
  const match = courts.find((c) => c.court_id === courtId);
  return match ? [match] : [];
}

