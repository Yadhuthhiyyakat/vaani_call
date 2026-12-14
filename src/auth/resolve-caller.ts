import type { BootstrapData, SessionConfig, SportItem } from '../booking/client.js';
import { SPORTS_CATALOGUE, SUPPORTED_LANGUAGES } from '../booking/prompt.js';

export interface ResolvedCallBootstrap {
  sessionConfig: SessionConfig;
  sports: SportItem[];
  languages: string[];
  keyterms: string[];
  apiConnected: boolean;
}

/** Masks a phone number for safe logging (e.g., +97150***0001). */
export function maskPhoneNumber(phone?: string): string {
  if (!phone) return 'unknown';
  const digits = phone.trim();
  if (digits.length <= 6) return '***';
  return `${digits.slice(0, 4)}***${digits.slice(-4)}`;
}

function normalizePhone(phone: string): string {
  return phone.replace(/[\s()-]/g, '');
}

/**
 * Resolves a SIP caller phone number (`sip.phoneNumber`) to an India Club SessionConfig.
 *
 * In production, replace the demo lookup table below with your India Club member-lookup /
 * auth endpoint (for example, from *.postman_collection.json).
 */
export async function resolveCallerSession(callerPhone?: string): Promise<SessionConfig> {
  const normalized = callerPhone ? normalizePhone(callerPhone) : '';
  const baseUrl = process.env.INDIA_CLUB_BASE_URL || 'http://127.0.0.1:8000';

  // Demo member directory for testing multiple callers if desired
  const demoDirectory: Record<string, Partial<SessionConfig>> = {
    '+971500000001': {
      userId: 'demo-user-1',
      memberId: 'IC-1001',
      memberName: 'Demo Member',
      emailId: 'member@example.com',
    },
  };

  const matched = normalized ? demoDirectory[normalized] : undefined;

  return {
    token: process.env.DEMO_SESSION_TOKEN || 'demo-token',
    userId: matched?.userId ?? (process.env.DEMO_USER_ID || 'demo-user-1'),
    memberId: matched?.memberId ?? (process.env.DEMO_MEMBER_ID || 'IC-1001'),
    emailId: matched?.emailId ?? (process.env.DEMO_EMAIL_ID || 'member@example.com'),
    gsm: normalized || (process.env.DEMO_PHONE_NUMBER || '+971500000001'),
    baseUrl,
    memberName: matched?.memberName,
    preferredLanguage: null,
  };
}

/**
 * Prefetches supported languages, sports catalogue, and the caller's saved preferred language
 * in a single fast call to the FastAPI + SQLite backend at SIP call start.
 */
export async function resolveCallerBootstrap(
  callerPhone: string | undefined,
  mockMode: boolean,
): Promise<ResolvedCallBootstrap> {
  const fallbackSession = await resolveCallerSession(callerPhone);
  const defaultSports: SportItem[] = SPORTS_CATALOGUE.map((s) => ({
    activity_id: s.activity_id,
    name: s.name,
  }));
  const defaultLanguages = [...SUPPORTED_LANGUAGES];
  const defaultKeyterms = defaultSports.map((s) => s.name);

  if (mockMode) {
    return {
      sessionConfig: fallbackSession,
      sports: defaultSports,
      languages: defaultLanguages,
      keyterms: defaultKeyterms,
      apiConnected: false,
    };
  }

  try {
    const url = `${fallbackSession.baseUrl.replace(/\/$/, '')}/api/bootstrap?phone=${encodeURIComponent(
      fallbackSession.gsm,
    )}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${fallbackSession.token}`,
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as BootstrapData;
    return {
      sessionConfig: {
        ...fallbackSession,
        userId: data.caller?.user_id || fallbackSession.userId,
        memberId: data.caller?.member_id || fallbackSession.memberId,
        memberName: data.caller?.member_name ?? fallbackSession.memberName,
        emailId: data.caller?.email_id || fallbackSession.emailId,
        gsm: data.caller?.phone || fallbackSession.gsm,
        preferredLanguage: data.caller?.preferred_language ?? null,
      },
      sports: data.sports?.length ? data.sports : defaultSports,
      languages: data.languages?.length ? data.languages : defaultLanguages,
      keyterms: data.keyterms?.length
        ? data.keyterms
        : (data.sports?.length ? data.sports : defaultSports).map((s) => s.name),
      apiConnected: true,
    };
  } catch (err) {
    console.warn(
      `[Bootstrap] Could not reach backend API (${fallbackSession.baseUrl}); using local defaults:`,
      err instanceof Error ? err.message : err,
    );
    return {
      sessionConfig: fallbackSession,
      sports: defaultSports,
      languages: defaultLanguages,
      keyterms: defaultKeyterms,
      apiConnected: false,
    };
  }
}

