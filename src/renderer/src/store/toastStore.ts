import { create } from 'zustand'

export type ToastKind = 'success' | 'info' | 'error'

export interface ToastItem {
  id: number
  kind: ToastKind
  text: string
}

const MAX_VISIBLE_TOASTS = 3
const DISMISS_MS: Record<ToastKind, number> = {
  success: 3200,
  info: 2600,
  error: 6000
}

let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()

interface ToastState {
  toasts: ToastItem[]
  push: (kind: ToastKind, text: string) => number
  dismiss: (id: number) => void
  clear: () => void
}

export const useToastStore = create<ToastState>()((set, get) => ({
  toasts: [],
  push: (kind, text) => {
    const id = nextId++
    set((state) => {
      const kept = state.toasts.slice(-(MAX_VISIBLE_TOASTS - 1))
      for (const dropped of state.toasts.slice(0, -(MAX_VISIBLE_TOASTS - 1))) {
        const timer = timers.get(dropped.id)
        if (timer) clearTimeout(timer)
        timers.delete(dropped.id)
      }
      return { toasts: [...kept, { id, kind, text }] }
    })
    const timer = setTimeout(() => get().dismiss(id), DISMISS_MS[kind])
    timers.set(id, timer)
    return id
  },
  dismiss: (id) => {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
    set((state) => (state.toasts.some((toast) => toast.id === id)
      ? { toasts: state.toasts.filter((toast) => toast.id !== id) }
      : state))
  },
  clear: () => {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    set({ toasts: [] })
  }
}))

export function showToast(kind: ToastKind, text: string): number {
  return useToastStore.getState().push(kind, text)
}
