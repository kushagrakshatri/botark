import { AgentCard } from '@a2a-js/sdk'
import { BOTARK_A2A_EXTENSION_URI } from '@shared/a2aTypes'
import type { TeamMemberInfo } from '@shared/teamEngine'

export const BOTARK_LOCAL_A2A_BASE = 'botark://local/agents'

/** Builds the A2A v1.0 AgentCard BotArk advertises for one room member (local wrapper). */
export function buildMemberAgentCard(member: TeamMemberInfo, opts: { appVersion: string }): AgentCard {
  return AgentCard.fromJSON({
    name: member.name,
    description: member.capabilities?.trim() || `${member.name} (${member.platform}) via BotArk`,
    version: opts.appVersion,
    supportedInterfaces: [
      {
        url: `${BOTARK_LOCAL_A2A_BASE}/${encodeURIComponent(member.botId)}`,
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0'
      }
    ],
    provider: { organization: 'BotArk', url: 'https://botark.space' },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extensions: [{ uri: BOTARK_A2A_EXTENSION_URI, description: 'BotArk team-room task metadata', required: true }]
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: `${member.platform}.chat`,
        name: `${member.name} chat`,
        description: member.capabilities?.trim() || `General requests handled by ${member.name}`,
        tags: [member.platform],
        examples: [],
        inputModes: ['text/plain'],
        outputModes: ['text/plain']
      }
    ]
  })
}
