import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"

/** 系统管理里「开关 + 说明」的统一行高与排版。 */
export function SettingRow({
  label,
  description,
  checked,
  disabled,
  onChange,
  hint
}: {
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  hint?: React.ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border py-3 last:border-b-0">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        <p className="max-w-prose text-xs text-muted-foreground">
          {description}
        </p>
        {hint ? (
          <p className="max-w-prose text-xs text-muted-foreground">{hint}</p>
        ) : null}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        aria-label={label}
      />
    </div>
  )
}

/** 「文本框 + 说明」行：Enter/失焦保存，Esc 还原，空值交给调用方拦。 */
export function SettingTextRow({
  label,
  description,
  value,
  maxLength,
  disabled,
  onSave
}: {
  label: string
  description: string
  value: string
  maxLength?: number
  disabled?: boolean
  onSave: (value: string) => void
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(value)
  const [prevValue, setPrevValue] = useState(value)

  // 仅在外部 value prop 真正变化时同步草稿，避免挂载后的延迟 passive effect
  // 覆盖用户（或测试里 user.clear）刚清空/输入的草稿。
  if (prevValue !== value) {
    setPrevValue(value)
    setDraft(value)
  }

  const commit = () => {
    if (disabled) return
    const next = draft.trim()
    if (!next || next === value) {
      setDraft(value)
      return
    }
    onSave(next)
  }

  const isClean = draft.trim() === value

  return (
    <div className="flex flex-col gap-2 border-b border-border py-3 last:border-b-0 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        <p className="max-w-prose text-xs text-muted-foreground">
          {description}
        </p>
      </div>
      <div className="flex w-full items-center gap-2 sm:w-auto">
        <Input
          value={draft}
          maxLength={maxLength}
          disabled={disabled}
          aria-label={label}
          className="h-8 w-full sm:w-56"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault()
              commit()
            }
            if (event.key === "Escape") {
              event.preventDefault()
              setDraft(value)
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          className="h-8 shrink-0"
          disabled={disabled || isClean}
          onClick={commit}
        >
          {t("common.save")}
        </Button>
      </div>
    </div>
  )
}
