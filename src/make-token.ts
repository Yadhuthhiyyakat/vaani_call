import 'dotenv/config';
import { RoomAgentDispatch, RoomConfiguration } from '@livekit/protocol';
import { AccessToken } from 'livekit-server-sdk';

async function main() {
  const url = process.env.LIVEKIT_URL;
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  const agentName = process.env.LIVEKIT_AGENT_NAME || 'india-club-voice-agent';

  if (!url || !apiKey || !apiSecret) {
    throw new Error('Missing LIVEKIT_URL, LIVEKIT_API_KEY, or LIVEKIT_API_SECRET in .env');
  }

  const roomName = `playground-${Date.now()}`;
  const token = new AccessToken(apiKey, apiSecret, {
    identity: 'test-caller',
    name: 'Test Caller',
  });

  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish: true,
    canSubscribe: true,
  });

  token.attributes = {
    'sip.phoneNumber': process.env.DEMO_PHONE_NUMBER || '+971500000001',
  };

  token.roomConfig = new RoomConfiguration({
    agents: [new RoomAgentDispatch({ agentName })],
  });

  const jwt = await token.toJwt();

  console.log('\nPaste these into https://agents-playground.livekit.io (Manual tab):\n');
  console.log(`LiveKit URL : ${url}`);
  console.log(`Token       : ${jwt}`);
  console.log(`Room        : ${roomName}`);
  console.log(`Agent Name  : ${agentName}\n`);
}

main().catch((err) => {
  console.error('Failed to generate token:', err);
  process.exit(1);
});

