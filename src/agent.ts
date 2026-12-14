import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ReadableStream, TransformStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import {
  type JobContext,
  WorkerOptions,
  cli,
  defineAgent,
  inference,
  llm,
  voice,
} from '@livekit/agents';
import * as google from '@livekit/agents-plugin-google';
import {
  ActivityHandling,
  Behavior,
  EndSensitivity,
  StartSensitivity,
  ThinkingLevel,
} from '@google/genai';
import { RoomServiceClient } from 'livekit-server-sdk';
import { z } from 'zod';
import {
  maskPhoneNumber,
  resolveCallerBootstrap,
} from './auth/resolve-caller.js';
import { IndiaClubClient } from './booking/client.js';
import { getTelephonySystemPrompt } from './booking/prompt.js';

const AGENT_NAME = process.env.LIVEKIT_AGENT_NAME || 'india-club-voice-agent';

function toHttpUrl(livekitUrl: string): string {
  return livekitUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

function getSttSettingsForLanguage(_langName?: string | null): {
  model: 'deepgram/nova-3';
  language: string;
} {
  return { model: 'deepgram/nova-3', language: 'en' };
}

/** Finds a connected remote participant (preferring a SIP caller) or waits briefly for one to join. */
async function waitForCallerParticipant(ctx: JobContext, timeoutMs = 5000) {
  const existing = Array.from(ctx.room.remoteParticipants.values());
  const sipExisting = existing.find(
    (p) => Boolean(p.attributes?.['sip.phoneNumber']) || p.identity.startsWith('sip_'),
  );
  if (sipExisting) return sipExisting;
  if (existing.length > 0) return existing[0];

  return await new Promise<(typeof existing)[number] | undefined>((resolve) => {
    const timer = setTimeout(() => {
      ctx.room.off('participantConnected', onJoin);
      resolve(undefined);
    }, timeoutMs);

    const onJoin = (participant: (typeof existing)[number]) => {
      clearTimeout(timer);
      ctx.room.off('participantConnected', onJoin);
      resolve(participant);
    };

    ctx.room.on('participantConnected', onJoin);
  });
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    await ctx.connect();
    console.log(`[Session] Connected to LiveKit room: ${ctx.room.name}`);

    const caller = await waitForCallerParticipant(ctx);
    const callerPhone = caller?.attributes?.['sip.phoneNumber'];
    const sipCallId = caller?.attributes?.['sip.callID'];

    console.log(
      `[Session] Caller joined: phone=${maskPhoneNumber(callerPhone)} callId=${sipCallId ?? 'playground'}`,
    );

    const mockMode = process.env.DEMO_MOCK_MODE !== 'false';
    const bootstrap = await resolveCallerBootstrap(callerPhone, mockMode);
    const sessionConfig = bootstrap.sessionConfig;
    const clubClient = new IndiaClubClient(sessionConfig, mockMode);
    console.log(
      `[Session] Mode=${mockMode ? 'mock' : 'api'} backend=${bootstrap.apiConnected ? sessionConfig.baseUrl : 'local-fallback'} savedLang=${sessionConfig.preferredLanguage ?? 'none'}`,
    );

    let hangUpTimer: NodeJS.Timeout | undefined;
    let hangUpPending = false;
    let farewellStarted = false;
    const disconnectRoom = () => {
      const roomName = ctx.room.name;
      if (!roomService || !roomName) return;
      void roomService
        .deleteRoom(roomName)
        .catch((err) => console.error('[Session] Failed to delete room:', err));
    };
    ctx.room.on('disconnected', () => {
      if (hangUpTimer) clearTimeout(hangUpTimer);
      console.log(`[Session] Room disconnected: ${ctx.room.name}`);
    });

    const livekitHttpUrl = toHttpUrl(process.env.LIVEKIT_URL ?? '');
    const roomService =
      livekitHttpUrl && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET
        ? new RoomServiceClient(
            livekitHttpUrl,
            process.env.LIVEKIT_API_KEY,
            process.env.LIVEKIT_API_SECRET,
          )
        : null;

    // --- India Club Booking Tools ---

    const getSportsTool = llm.tool({
      description: 'Get the list of available sports and their activity IDs at India Club.',
      parameters: z.object({}),
      execute: async () => {
        console.log('[Tool] get_sports');
        const result = await clubClient.getSports();
        return JSON.stringify(result);
      },
    });

    const getSlotsForActivityTool = llm.tool({
      description:
        'Get available courts and time slots for a sport activity ID on a given date (within 15 days in Dubai time).',
      parameters: z.object({
        activity_id: z.number().describe('Sport activity ID (Badminton=3, Tennis=4, Squash=5, Pickle Ball=53, Cool Sportz=2)'),
        booking_date: z.string().describe('Date such as today, tomorrow, Friday, or YYYY-MM-DD'),
      }),
      execute: async ({ activity_id, booking_date }) => {
        console.log(`[Tool] get_available_slots_for_activity activity=${activity_id} date=${booking_date}`);
        const result = await clubClient.getAvailableSlotsForActivity(activity_id, booking_date);
        return JSON.stringify(result);
      },
    });

    const getSlotsForCourtTool = llm.tool({
      description: 'Get available time slots for a specific court ID on a given date.',
      parameters: z.object({
        court_id: z.number().describe('Specific court ID'),
        booking_date: z.string().describe('Date such as today, tomorrow, Friday, or YYYY-MM-DD'),
      }),
      execute: async ({ court_id, booking_date }) => {
        console.log(`[Tool] get_available_slots_for_court court=${court_id} date=${booking_date}`);
        const result = await clubClient.getAvailableSlotsForCourt(court_id, booking_date);
        return JSON.stringify(result);
      },
    });

    const createBookingTool = llm.tool({
      description:
        'Create a court booking after the caller has explicitly confirmed sport, exact court name, date, and time.',
      parameters: z.object({
        activity: z.number().describe('Sport activity ID'),
        court_id: z.number().describe('Exact Court ID matching court_name from availability lookup'),
        court_name: z
          .string()
          .describe('Exact court name the caller confirmed (e.g. "Badminton Court 1")'),
        slot_id: z.number().describe('Slot ID returned by availability lookup'),
        date_from: z.string().describe('Play date (today, tomorrow, or YYYY-MM-DD)'),
      }),
      execute: async ({ activity, court_id, court_name, slot_id, date_from }) => {
        console.log(
          `[Tool] create_booking activity=${activity} court=${court_id} ("${court_name}") slot=${slot_id} date=${date_from} member=${sessionConfig.memberId}`,
        );
        const result = await clubClient.createBooking({
          activity,
          court_id,
          court_name,
          slot_id,
          date_from,
        });
        return JSON.stringify(result);
      },
    });

    const cancelBookingTool = llm.tool({
      description: 'Cancel an existing confirmed booking by its reference code (e.g. IC-100001).',
      parameters: z.object({
        reference: z.string().describe('Booking reference code such as IC-100001'),
      }),
      execute: async ({ reference }) => {
        console.log(`[Tool] cancel_booking ref=${reference}`);
        const result = await clubClient.cancelBooking(reference);
        return JSON.stringify(result);
      },
    });

    const hangUpTool = llm.tool({
      description:
        'End the phone call when the caller says thank you or goodbye. Call this immediately WITHOUT speaking first; once it returns, say your brief warm farewell.',
      parameters: z.object({}),
      execute: async () => {
        const roomName = ctx.room.name;
        console.log(`[Tool] hang_up triggered for room=${roomName ?? 'unknown'}`);
        if (!hangUpPending) {
          hangUpPending = true;
          farewellStarted = false;
          // Fallback in case no farewell audio plays after the tool call
          hangUpTimer = setTimeout(disconnectRoom, 7000);
        }
        return JSON.stringify({
          status: 'say_farewell_now',
          instruction:
            'Say a short, warm goodbye now (for example: "You are welcome! Have a great game, goodbye!") in the caller locked language.',
        });
      },
    });

    const allowBargeIn = process.env.ALLOW_BARGE_IN === 'true';
    const pipelineMode = process.env.VOICE_PIPELINE_MODE !== 'realtime';
    const apiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
    const voiceName = process.env.GEMINI_LIVE_VOICE_NAME || 'Aoede';

    let session: voice.AgentSession;
    if (pipelineMode) {
      const initialStt = getSttSettingsForLanguage('English');
      const sttInstance = new inference.STT({
        model: initialStt.model,
        language: initialStt.language,
        modelOptions: { keyterm: bootstrap.keyterms, smart_format: true, numerals: true },
      } as ConstructorParameters<typeof inference.STT>[0]);

      const textModel = process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite';
      const textLlm = new google.LLM({
        model: textModel,
        apiKey,
        thinkingConfig: textModel.includes('2.5')
          ? { thinkingBudget: 0 }
          : { thinkingLevel: ThinkingLevel.MINIMAL },
      });

      const tts = new inference.TTS({
        model: 'cartesia/sonic-3',
        fallback: 'deepgram/aura-2:asteria',
      });

      console.log(
        `[Pipeline] STT=${initialStt.model}(${initialStt.language}) LLM=${textModel} TTS=cartesia/sonic-3`,
      );

      session = new voice.AgentSession({
        // Silero VAD owns turn start/end so empty STT endpointing ticks don't flush mid-utterance
        vad: new inference.VAD({
          model: 'silero',
          activationThreshold: 0.55,
          minSilenceDuration: 350,
        }),
        stt: sttInstance,
        llm: textLlm,
        tts,
        turnHandling: {
          turnDetection: 'vad',
          interruption: {
            enabled: allowBargeIn,
          },
          endpointing: {
            minDelay: 250,
          },
        },
      });
    } else {
      // Direct voice-to-LLM audio mode (VOICE_PIPELINE_MODE=realtime, no separate STT/TTS)
      const geminiModel =
        process.env.GEMINI_LIVE_MODEL || 'gemini-2.5-flash-native-audio-preview-12-2025';
      const silenceMs = Number(process.env.GEMINI_LIVE_SILENCE_MS || 550);
      console.log(
        `[Realtime] Direct audio-to-LLM (no STT/TTS) model=${geminiModel} voice=${voiceName} bargeIn=${allowBargeIn}`,
      );
      const realtimeModel = new google.realtime.RealtimeModel({
        model: geminiModel,
        voice: voiceName,
        apiKey,
        toolBehavior: Behavior.BLOCKING,
        realtimeInputConfig: {
          activityHandling: allowBargeIn
            ? ActivityHandling.START_OF_ACTIVITY_INTERRUPTS
            : ActivityHandling.NO_INTERRUPTION,
          automaticActivityDetection: {
            disabled: false,
            startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_UNSPECIFIED,
            endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_UNSPECIFIED,
            prefixPaddingMs: 120,
            silenceDurationMs: Number.isFinite(silenceMs) ? silenceMs : 550,
          },
        },
        ...(geminiModel.includes('2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      });

      session = new voice.AgentSession({
        llm: realtimeModel,
        aecWarmupDuration: 1000,
        turnHandling: {
          turnDetection: 'realtime_llm',
          interruption: {
            enabled: allowBargeIn,
            minDuration: 500,
          },
        },
      });
    }

    session.on(voice.AgentSessionEventTypes.AgentStateChanged, (ev) => {
      const ts = new Date().toISOString().slice(11, 23);
      console.log(`[${ts}] [State] ${ev.oldState} -> ${ev.newState}`);
      if (hangUpPending && ev.newState === 'speaking') {
        farewellStarted = true;
      } else if (
        hangUpPending &&
        farewellStarted &&
        ev.oldState === 'speaking' &&
        ev.newState === 'listening'
      ) {
        hangUpPending = false;
        if (hangUpTimer) clearTimeout(hangUpTimer);
        // Wait briefly for the final farewell RTP audio to finish playing before SIP BYE
        hangUpTimer = setTimeout(disconnectRoom, 900);
      }
    });
    session.on(voice.AgentSessionEventTypes.UserStateChanged, (ev) => {
      const ts = new Date().toISOString().slice(11, 23);
      console.log(`[${ts}] [UserState] ${ev.oldState} -> ${ev.newState}`);
    });
    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (ev.transcript.trim()) {
        console.log(`${ev.isFinal ? '[User]' : '[User~]'} ${ev.transcript}`);
      }
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === 'message' && ev.item.role === 'assistant') {
        const text = ev.item.content
          .filter((c): c is string => typeof c === 'string')
          .join(' ')
          .trim();
        if (text) console.log(`[Agent] ${text}`);
      }
    });
    session.on(voice.AgentSessionEventTypes.Error, (ev) => {
      const inner = 'error' in ev.error ? ev.error.error : ev.error;
      const msg = inner instanceof Error ? inner.message : JSON.stringify(inner);
      const isQuota = /429|resource_exhausted|quota|rate.?limit|1008|1011/i.test(msg);
      console.error(
        isQuota
          ? `[QUOTA/RATE LIMIT] ${msg}`
          : `[Session Error] (${ev.error.label}) ${msg}`,
      );
    });

    class MonitoredAgent extends voice.Agent {
      override async sttNode(
        audio: Parameters<voice.Agent['sttNode']>[0],
        modelSettings: Parameters<voice.Agent['sttNode']>[1],
      ) {
        let lastLogMs = 0;
        let framesSinceLog = 0;
        let sumSq = 0;
        let sampleCount = 0;
        let maxPeak = 0;
        const source =
          audio instanceof ReadableStream
            ? audio
            : ReadableStream.from(audio as AsyncIterable<never>);
        const monitored = source.pipeThrough(
          new TransformStream({
            transform(frame: { data: Int16Array; sampleRate: number; channels: number }, controller) {
              const data = frame.data;
              for (let i = 0; i < data.length; i++) {
                const v = data[i] ?? 0;
                const a = v < 0 ? -v : v;
                if (a > maxPeak) maxPeak = a;
                sumSq += v * v;
              }
              sampleCount += data.length;
              framesSinceLog += 1;
              const now = Date.now();
              if (now - lastLogMs >= 2000 && sampleCount > 0) {
                const rms = Math.round(Math.sqrt(sumSq / sampleCount));
                console.log(
                  `[AudioIn] rate=${frame.sampleRate} ch=${frame.channels} frames=${framesSinceLog} rms=${rms} peak=${maxPeak}`,
                );
                lastLogMs = now;
                framesSinceLog = 0;
                sumSq = 0;
                sampleCount = 0;
                maxPeak = 0;
              }
              controller.enqueue(frame);
            },
          }),
        );
        return voice.Agent.default.sttNode(
          this,
          monitored as Parameters<voice.Agent['sttNode']>[0],
          modelSettings,
        );
      }
    }

    const agent = new MonitoredAgent({
      instructions: getTelephonySystemPrompt(
        sessionConfig.memberName ?? sessionConfig.memberId,
        {
          sports: bootstrap.sports,
          languages: bootstrap.languages,
          preferredLanguage: sessionConfig.preferredLanguage,
        },
      ),
      tools: {
        get_sports: getSportsTool,
        get_available_slots_for_activity: getSlotsForActivityTool,
        get_available_slots_for_court: getSlotsForCourtTool,
        create_booking: createBookingTool,
        cancel_booking: cancelBookingTool,
        hang_up: hangUpTool,
      },
    });

    await session.start({
      agent,
      room: ctx.room,
      // Skip local FFmpeg audio recording in dev so it doesn't block the event loop between turns
      record: { audio: false },
    });

    const openingReplyPrompt =
      'Greet the India Club Dubai caller warmly in English and immediately ask which sport and day they would like to book.';

    await session.generateReply({
      instructions: openingReplyPrompt,
    });
  },
});

async function isBackendHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Auto-starts the local FastAPI + SQLite server if DEMO_MOCK_MODE=false and port 8000 is down. */
async function ensureLocalBackendRunning(): Promise<void> {
  if (process.env.DEMO_MOCK_MODE !== 'false') return;
  const baseUrl = (process.env.INDIA_CLUB_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return;
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return;
  if (await isBackendHealthy(baseUrl)) {
    console.log(`[API] Using running FastAPI backend at ${baseUrl}`);
    return;
  }

  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const venvUvicorn = resolve(projectRoot, 'backend/.venv/bin/uvicorn');
  const uvicornBin = existsSync(venvUvicorn) ? venvUvicorn : 'uvicorn';
  const port = parsed.port || '8000';

  console.log(`[API] Starting local FastAPI + SQLite backend at ${baseUrl}...`);
  const apiProc: ChildProcess = spawn(
    uvicornBin,
    ['backend.main:app', '--host', parsed.hostname, '--port', port],
    { cwd: projectRoot, stdio: ['ignore', 'ignore', 'pipe'] },
  );

  apiProc.stderr?.on('data', (chunk: Buffer) => {
    const line = chunk.toString().trim();
    if (line && /error|traceback|exception/i.test(line)) {
      console.error(`[API] ${line}`);
    }
  });

  process.once('exit', () => {
    if (!apiProc.killed) apiProc.kill('SIGTERM');
  });

  for (let i = 0; i < 30; i += 1) {
    if (await isBackendHealthy(baseUrl)) {
      console.log(`[API] FastAPI + SQLite ready at ${baseUrl}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  console.warn(`[API] FastAPI did not respond at ${baseUrl} within 4.5s; run "npm run api" manually.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await ensureLocalBackendRunning();
  cli.runApp(
    new WorkerOptions({
      agent: fileURLToPath(import.meta.url),
      agentName: AGENT_NAME,
    }),
  );
}

