import { useEffect, useState } from 'react'
import { Sparkles } from 'lucide-react'
import type { ConductorProviderKind, ConductorSettings } from '@shared/teamEngine'
import { Button } from '@/components/ui/Button'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'

const DEFAULT_MODEL = 'gemini-helium'

export function TeamConductorSettingsCard() {
  const tr = useT()
  const [provider, setProvider] = useState<ConductorProviderKind>('gemini-api')
  const [model, setModel] = useState(DEFAULT_MODEL)
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const team = getBridge()?.team
    if (!team?.getConductorSettings) return
    void team
      .getConductorSettings()
      .then((settings: ConductorSettings) => {
        setProvider(settings.provider)
        setModel(settings.model || DEFAULT_MODEL)
      })
      .catch(() => undefined)
  }, [])

  const save = async (nextProvider: ConductorProviderKind, nextModel: string) => {
    const team = getBridge()?.team
    if (!team?.setConductorSettings) return
    const trimmed = nextModel.trim() || DEFAULT_MODEL
    setSaving(true)
    setError(null)
    setSavedNotice(null)
    try {
      const updated = await team.setConductorSettings({
        provider: nextProvider,
        model: trimmed
      })
      setProvider(updated.provider)
      setModel(updated.model)
      setSavedNotice(tr('Conductor settings saved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      data-testid="team-conductor-settings-card"
      className="overflow-hidden rounded-2xl border border-line bg-surface shadow-soft"
    >
      <div className="flex items-center gap-2 border-b border-line bg-sunken/40 px-4 py-2.5">
        <Sparkles className="size-4 text-accent-600" />
        <span className="text-[13px] font-medium text-ink">{tr('Team Conductor')}</span>
      </div>
      <div className="divide-y divide-line">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Conductor provider')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Choose how Team rooms orchestrate turns (Gemini API, local Agy CLI, or Mock).')}
            </p>
          </div>
          <SegmentedControl<ConductorProviderKind>
            size="sm"
            value={provider}
            onValueChange={(next) => {
              setProvider(next)
              void save(next, model)
            }}
            options={[
              { value: 'gemini-api', label: 'Gemini API' },
              { value: 'agy-cli', label: 'Agy CLI' },
              { value: 'mock', label: 'Mock' }
            ]}
          />
        </div>

        <form
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
          onSubmit={(e) => {
            e.preventDefault()
            void save(provider, model)
          }}
        >
          <div>
            <p className="text-[14px] font-medium text-ink">{tr('Conductor model')}</p>
            <p className="text-[12px] text-ink-muted">
              {tr('Default: gemini-helium (configurable without env vars).')}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              data-testid="conductor-model-input"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={DEFAULT_MODEL}
              className="h-8 w-48 rounded-lg border border-line bg-canvas px-2.5 font-mono text-[12px] text-ink outline-none focus:border-accent-600"
            />
            <Button size="sm" variant="secondary" type="submit" disabled={saving}>
              {tr('Save')}
            </Button>
          </div>
        </form>

        {(savedNotice || error) && (
          <div className="px-4 py-2 text-[12px]">
            {savedNotice && <p className="text-status-online-ink">{savedNotice}</p>}
            {error && <p className="text-status-error">{error}</p>}
          </div>
        )}
      </div>
    </div>
  )
}
