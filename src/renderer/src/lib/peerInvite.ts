/** Renderer-side invite hints. The main process stays the only validator of a token. */
const INVITE_PREFIX = 'botark://peer-invite?'
/** Same byte cap as `INVITE_TOKEN_MAX_BYTES` in the main process. */
const INVITE_MAX_LENGTH = 2048
/** Same domain separator as `peerIdFromPublicKeys` in `src/main/peersync/keys.ts`. */
const PEER_ID_DOMAIN = new TextEncoder().encode('botark-peer-v1')

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url32(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null
  const binary = atob(`${text.replace(/-/g, '+').replace(/_/g, '/')}=`)
  if (binary.length !== 32) return null
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return encodeBase64Url(bytes) === text ? bytes : null
}

/**
 * Return `text` as an invite token when the whole text is one unexpired invite,
 * or null. An invite embedded in other text is ignored on purpose.
 */
export function findPeerInvite(text: string, now = Date.now(), ownToken?: string | null): string | null {
  const token = text.trim()
  if (token.length > INVITE_MAX_LENGTH || !token.startsWith(INVITE_PREFIX) || /\s/.test(token)) return null
  if (token === ownToken) return null
  const expiry = new URLSearchParams(token.slice(INVITE_PREFIX.length)).getAll('exp')
  if (expiry.length !== 1 || !/^[1-9]\d{0,15}$/.test(expiry[0]!)) return null
  return Number(expiry[0]) > now ? token : null
}

/** Derive an invite's inviter `peerId` for renderer UX hints only; the main process still validates pairing. */
export async function inviterPeerId(token: string): Promise<string | null> {
  const trimmed = token.trim()
  if (trimmed.length > INVITE_MAX_LENGTH || !trimmed.startsWith(INVITE_PREFIX) || /\s/.test(trimmed)) return null
  const params = new URLSearchParams(trimmed.slice(INVITE_PREFIX.length))
  const pkValues = params.getAll('pk')
  const spkValues = params.getAll('spk')
  if (pkValues.length !== 1 || spkValues.length !== 1) return null
  const pk = decodeBase64Url32(pkValues[0]!)
  const spk = decodeBase64Url32(spkValues[0]!)
  if (!pk || !spk || typeof crypto?.subtle?.digest !== 'function') return null
  try {
    const input = new Uint8Array(PEER_ID_DOMAIN.length + pk.length + spk.length)
    input.set(PEER_ID_DOMAIN, 0)
    input.set(pk, PEER_ID_DOMAIN.length)
    input.set(spk, PEER_ID_DOMAIN.length + pk.length)
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
    return encodeBase64Url(digest)
  } catch {
    return null
  }
}

/** Also suppresses rotated or parameter-reordered invites issued by this desktop's `ownPeerId`. */
export async function findPeerInviteAsync(
  text: string,
  options: { now?: number; ownToken?: string | null; ownPeerId?: string | null } = {}
): Promise<string | null> {
  const token = findPeerInvite(text, options.now ?? Date.now(), options.ownToken)
  if (!token || !options.ownPeerId) return token
  return (await inviterPeerId(token)) === options.ownPeerId ? null : token
}

/** Whole seconds left, rounded up so the invite reads 0:00 only once it has expired. */
export function inviteSecondsLeft(expiresAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

/** `m:ss` countdown. */
export function formatInviteCountdown(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
