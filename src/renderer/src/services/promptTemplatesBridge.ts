import { getBridge } from '@/lib/bridge'
import {
  clearLegacyPromptLibrary,
  readLegacyPromptLibrary,
  starterPromptTemplates,
  usePromptStore
} from '@/store/promptStore'

/**
 * Connect the renderer prompt library to the main-process `0600` store.
 * On first launch the main store is unseeded: migrate any legacy
 * `localStorage` library (or seed starter templates) and remove the legacy key.
 */
export function startPromptTemplatesBridge(): () => void {
  const bridge = getBridge()?.promptTemplates
  if (!bridge) return () => {}
  let active = true

  const unsubscribe = bridge.onChanged((view) => {
    if (active) usePromptStore.getState().applyState(view)
  })

  void bridge
    .request({ op: 'list' })
    .then(async (view) => {
      if (!active) return
      if (view.seeded) {
        usePromptStore.getState().applyState(view)
        clearLegacyPromptLibrary()
        return
      }
      const seed = readLegacyPromptLibrary() ?? starterPromptTemplates()
      const seeded = await bridge.request({ op: 'replaceAll', templates: seed })
      if (!active) return
      usePromptStore.getState().applyState(seeded)
      clearLegacyPromptLibrary()
    })
    .catch(() => {
      /* Keep the in-memory library usable if the main process is unavailable. */
    })

  return () => {
    active = false
    unsubscribe()
  }
}
