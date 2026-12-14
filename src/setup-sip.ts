import 'dotenv/config';
import { RoomAgentDispatch, RoomConfiguration } from '@livekit/protocol';
import { SipClient } from 'livekit-server-sdk';

function toHttpUrl(livekitUrl: string): string {
  return livekitUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

async function main() {
  const url = process.env.LIVEKIT_URL;
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  const inboundNumber = process.env.SIP_INBOUND_NUMBER;
  const agentName = process.env.LIVEKIT_AGENT_NAME || 'india-club-voice-agent';

  if (!url || !apiKey || !apiSecret) {
    throw new Error('Missing LIVEKIT_URL, LIVEKIT_API_KEY, or LIVEKIT_API_SECRET in .env');
  }
  if (!inboundNumber) {
    throw new Error('Missing SIP_INBOUND_NUMBER (E.164 format, e.g. +15551234567) in .env');
  }

  const sip = new SipClient(toHttpUrl(url), apiKey, apiSecret);

  console.log(`Creating Inbound SIP Trunk for ${inboundNumber}...`);
  const trunk = await sip.createSipInboundTrunk(
    'India Club Inbound Trunk',
    [inboundNumber],
    {
      krispEnabled: true,
    },
  );
  console.log(`Inbound Trunk created: ${trunk.sipTrunkId}`);

  console.log(`Creating Inbound Dispatch Rule -> agent "${agentName}"...`);
  const rule = await sip.createSipDispatchRule(
    {
      type: 'individual',
      roomPrefix: 'ic-call-',
    },
    {
      name: 'India Club Voice Booking Dispatch',
      trunkIds: [trunk.sipTrunkId],
      roomConfig: new RoomConfiguration({
        agents: [
          new RoomAgentDispatch({
            agentName,
          }),
        ],
      }),
    },
  );
  console.log(`Dispatch Rule created: ${rule.sipDispatchRuleId}`);
  console.log('Done! Incoming calls to your number will now route to the India Club agent.');
}

main().catch((err) => {
  console.error('SIP setup failed:', err);
  process.exit(1);
});

