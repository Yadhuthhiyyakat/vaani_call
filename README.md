# Vaanix Demo — LiveKit SIP & Telephony (India Club)

A standalone demo of the **Vaani X India Club Voice Booking Assistant** answering **inbound phone calls** using **LiveKit SIP**, **LiveKit Agents (Node.js)**, and **Gemini Live** (`Aoede`).

It includes a **built-in Mock Mode** (`DEMO_MOCK_MODE=true`) so you can test the full phone call booking experience immediately without needing live India Club credentials, and a **Live Mode** (`DEMO_MOCK_MODE=false`) wired to the India Club API endpoints.

---

## How It Works

```text
Member Phone (PSTN)
  --> Phone Provider (Twilio / Telnyx) forwards call via SIP
  --> LiveKit Inbound Trunk + Dispatch Rule creates a room + reads sip.phoneNumber
  --> This Node.js Agent joins the room (src/agent.ts)
  --> Gemini Live (Aoede) talks to the caller & runs India Club booking tools
  --> hang_up deletes the LiveKit room so the phone call ends cleanly
```

## Project Files

| File | What it does |
| :--- | :--- |
| `backend/db.py` | SQLite schema (`vaanix.db`) + seed data for languages, sports, courts, slots, and callers |
| `backend/main.py` | FastAPI endpoints (`/api/bootstrap`, `/api/caller/language`, `/api/get_sports`, slots, bookings) |
| `src/agent.ts` | LiveKit voice agent: prefetches backend data on call start, runs tools, hangs up cleanly |
| `src/setup-sip.ts` | One-time script to create your LiveKit Inbound Trunk + Dispatch Rule |
| `src/auth/resolve-caller.ts` | Calls `/api/bootstrap` at SIP join to load caller profile, sports, and saved language |
| `src/booking/dates.ts` | Dubai (`Asia/Dubai`) date parsing + 15-day booking window check |
| `src/booking/prompt.ts` | Phone-friendly system prompt injected with DB sports, languages, and saved caller language |
| `src/booking/client.ts` | HTTP client wired to FastAPI + SQLite (or in-memory mock mode) with slot cross-check |

---

## Step-by-Step Instructions

### 1. Install Dependencies
From `/home/yadhukrishnatm/Desktop/AI/Vaanix_demo`:

```bash
npm install
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements.txt
cp .env.example .env
```

### 2. Start the FastAPI + SQLite Backend (Terminal 1)
```bash
npm run api
```
This creates `backend/vaanix.db`, seeds languages/sports/courts/slots, and serves the API at `http://127.0.0.1:8000` (Swagger docs at `http://127.0.0.1:8000/docs`).

To inspect bookings or reset demo data anytime:
- View bookings: `curl http://127.0.0.1:8000/api/bookings`
- Reset bookings + saved language: `curl -X POST http://127.0.0.1:8000/api/demo/reset`

### 2. Fill In Your Keys in `.env`
1. **LiveKit Cloud (free tier works):**
   - Sign up at [cloud.livekit.io](https://cloud.livekit.io) and create a project.
   - Go to **Settings -> Keys**, copy **WebSocket URL**, **API Key**, and **API Secret** into `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`.
2. **Google Gemini API Key:**
   - Create an API key in Google AI Studio and set `GOOGLE_API_KEY`.
3. Keep `DEMO_MOCK_MODE=true` for your first test.

### 3. Test First Without a Phone Number (LiveKit Playground)
Start the agent worker locally:

```bash
npm run dev
```

You should see it connect and register `india-club-voice-agent`.
Now open the **LiveKit Cloud Agents Playground** in your browser (under your LiveKit project), connect to a room dispatching `india-club-voice-agent`, and speak into your mic:
- *"Hi, I want to book a badminton court tomorrow at 6 PM."*
- Confirm when it asks (`"Yes, confirm"`).
- Say `"Thanks, goodbye"` and watch it trigger `hang_up`.

### 4. Connect a Real Phone Number (Twilio or Telnyx + LiveKit SIP)
1. **Get your LiveKit SIP URI:**
   - In LiveKit Cloud, go to **Settings -> SIP** and copy your project's SIP endpoint host (for example, `sip:<your-project>.sip.livekit.cloud`).
2. **Buy a phone number on Twilio or Telnyx:**
   - Point incoming calls on that number (Origination SIP URI / SIP Trunk) to your LiveKit SIP URI.
   - Put that phone number in `.env` as `SIP_INBOUND_NUMBER=+15551234567` (E.164 format).
3. **Register the Trunk & Dispatch Rule in LiveKit (run once):**

```bash
npm run setup-sip
```

This creates:
- An **Inbound SIP Trunk** with background noise cancellation (`krispEnabled: true`).
- An **Individual Dispatch Rule** (`ic-call-...`) that automatically assigns `india-club-voice-agent` to every incoming call.

### 5. Make a Real Phone Call!
Keep `npm run dev` running in your terminal and **call your Twilio/Telnyx phone number** from your mobile phone:
- The agent answers in ~1–2 seconds.
- Try interrupting it mid-sentence (barge-in).
- Try asking for a date more than 15 days out (it will politely explain the 15-day window).
- Confirm a booking, hear the demo reference code, and say goodbye—your phone call will hang up automatically.

### 6. Connecting to the Real India Club API Later
1. Set `DEMO_MOCK_MODE=false` and `INDIA_CLUB_BASE_URL` in `.env`.
2. Update `src/auth/resolve-caller.ts` to look up the member's `token`, `userId`, `memberId`, and `emailId` from `sip.phoneNumber` using the India Club auth/lookup endpoint from your `*.postman_collection.json`.

# vaani_call
# vaani_call
