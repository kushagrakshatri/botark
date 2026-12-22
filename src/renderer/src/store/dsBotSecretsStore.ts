import { create } from 'zustand'
import type {
  DsBotSecretsView,
  DsBotSecretScopeChoice,
  DsBotSecretWriteRequest,
  DsBotSecretWriteResponse
} from '@shared/ipc'
import { getBridge } from '@/lib/bridge'

export type DsBotSecretInFlightOp = DsBotSecretWriteRequest['op']

export interface DsBotSecretError {
  code: string
  message: string
  at: number
}

interface DsBotSecretsState {
  /** Metadata-only snapshots keyed by accountId. Never persisted. */
  byAccount: Record<string, DsBotSecretsView>
  inFlightByRequest: Readonly<Record<string, DsBotSecretInFlightOp>>
  errorByRequest: Readonly<Record<string, DsBotSecretError>>
  applySnapshot: (snapshot: DsBotSecretsView) => void
  refresh: (accountId: string) => Promise<DsBotSecretsView | undefined>
  fill: (accountId: string, requestId: string, value: string, scope?: DsBotSecretScopeChoice) => Promise<DsBotSecretWriteResponse>
  fillReference: (accountId: string, requestId: string, reference: string, scope?: DsBotSecretScopeChoice) => Promise<DsBotSecretWriteResponse>
  allow: (accountId: string, requestId: string) => Promise<DsBotSecretWriteResponse>
  cancel: (accountId: string, requestId: string) => Promise<DsBotSecretWriteResponse>
  clearAccount: (accountId: string) => void
}

function snapshotFingerprint(view: DsBotSecretsView): string {
  return JSON.stringify([
    view.supported,
    view.readOnly,
    view.locked,
    view.lockReason,
    view.secretShellMode,
    view.requests,
    view.secrets
  ])
}

function settledRequestIds(view: DsBotSecretsView): Set<string> {
  return new Set(view.requests.filter((r) => r.status !== 'pending').map((r) => r.id))
}

const refreshInFlight = new Map<string, Promise<DsBotSecretsView | undefined>>()
const writeInFlight = new Map<string, Promise<DsBotSecretWriteResponse>>()

export const useDsBotSecretsStore = create<DsBotSecretsState>()((set, get) => {
  const submit = (req: DsBotSecretWriteRequest): Promise<DsBotSecretWriteResponse> => {
    const existing = writeInFlight.get(req.requestId)
    if (existing) return existing

    const promise = (async (): Promise<DsBotSecretWriteResponse> => {
      const bridge = getBridge()?.dsBot
      if (!bridge?.secretWrite) {
        return { ok: false, code: 'unavailable', message: 'DS Bot IPC unavailable (Electron main required)' }
      }
      set((s) => {
        const nextErrors = { ...s.errorByRequest }
        delete nextErrors[req.requestId]
        return {
          inFlightByRequest: { ...s.inFlightByRequest, [req.requestId]: req.op },
          errorByRequest: nextErrors
        }
      })
      try {
        const res = await bridge.secretWrite(req)
        if (res.ok) {
          get().applySnapshot(res.snapshot)
        } else {
          set((s) => {
            const target = s.byAccount[req.accountId]?.requests.find((r) => r.id === req.requestId)
            if (target && target.status !== 'pending') return s
            return {
              errorByRequest: {
                ...s.errorByRequest,
                [req.requestId]: { code: res.code, message: res.message, at: Date.now() }
              }
            }
          })
          void get().refresh(req.accountId).catch(() => undefined)
        }
        return res
      } catch (error) {
        const message = error instanceof Error ? error.message : 'DS Bot secret request failed'
        set((s) => ({
          errorByRequest: {
            ...s.errorByRequest,
            [req.requestId]: { code: 'failed', message, at: Date.now() }
          }
        }))
        return { ok: false, code: 'failed', message }
      } finally {
        writeInFlight.delete(req.requestId)
        set((s) => {
          if (!s.inFlightByRequest[req.requestId]) return s
          const next = { ...s.inFlightByRequest }
          delete next[req.requestId]
          return { inFlightByRequest: next }
        })
      }
    })()

    writeInFlight.set(req.requestId, promise)
    return promise
  }

  return {
    byAccount: {},
    inFlightByRequest: {},
    errorByRequest: {},

    applySnapshot(snapshot) {
      if (!snapshot || typeof snapshot.accountId !== 'string' || !snapshot.accountId) return
      set((s) => {
        const prev = s.byAccount[snapshot.accountId]
        const sameView = prev && snapshotFingerprint(prev) === snapshotFingerprint(snapshot)
        const nextView = sameView ? prev : snapshot
        const settled = settledRequestIds(snapshot)
        let nextInFlight: Record<string, DsBotSecretInFlightOp> = s.inFlightByRequest
        let nextErrors: Record<string, DsBotSecretError> = s.errorByRequest
        for (const id of settled) {
          if (nextInFlight[id]) {
            if (nextInFlight === s.inFlightByRequest) nextInFlight = { ...nextInFlight }
            delete nextInFlight[id]
          }
          if (nextErrors[id]) {
            if (nextErrors === s.errorByRequest) nextErrors = { ...nextErrors }
            delete nextErrors[id]
          }
        }
        if (sameView && nextInFlight === s.inFlightByRequest && nextErrors === s.errorByRequest) return s
        return {
          byAccount: sameView ? s.byAccount : { ...s.byAccount, [snapshot.accountId]: nextView },
          inFlightByRequest: nextInFlight,
          errorByRequest: nextErrors
        }
      })
    },

    async refresh(accountId) {
      if (!accountId) return undefined
      const existing = refreshInFlight.get(accountId)
      if (existing) return existing
      const promise = (async (): Promise<DsBotSecretsView | undefined> => {
        const bridge = getBridge()?.dsBot
        if (!bridge?.rpc) return undefined
        try {
          const res = await bridge.rpc({ accountId, op: 'listSecrets' })
          if (res.ok && res.data && typeof res.data === 'object') {
            const snapshot = res.data as DsBotSecretsView
            get().applySnapshot(snapshot)
            return snapshot
          }
        } catch {
          /* keep last known metadata */
        } finally {
          refreshInFlight.delete(accountId)
        }
        return undefined
      })()
      refreshInFlight.set(accountId, promise)
      return promise
    },

    fill: (accountId, requestId, value, scope) => submit({ accountId, op: 'fill', requestId, value, ...(scope ? { scope } : {}) }),
    fillReference: (accountId, requestId, reference, scope) =>
      submit({ accountId, op: 'fillReference', requestId, reference, ...(scope ? { scope } : {}) }),
    allow: (accountId, requestId) => submit({ accountId, op: 'allow', requestId }),
    cancel: (accountId, requestId) => submit({ accountId, op: 'cancel', requestId }),

    clearAccount(accountId) {
      set((s) => {
        if (!s.byAccount[accountId]) return s
        const next = { ...s.byAccount }
        delete next[accountId]
        return { byAccount: next }
      })
    }
  }
})

export function resetDsBotSecretsStoreForTests(): void {
  refreshInFlight.clear()
  writeInFlight.clear()
  useDsBotSecretsStore.setState({ byAccount: {}, inFlightByRequest: {}, errorByRequest: {} })
}
