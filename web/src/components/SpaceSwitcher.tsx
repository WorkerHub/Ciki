import { cn } from "cn"
import {
  Boxes,
  Check,
  ChevronsUpDown,
  Download,
  Plus,
  Settings,
  Upload
} from "lucide-react"
import { lazy, Suspense, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "react-router"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CreateSpaceDialog } from "@/components/CreateSpaceDialog"

const ExportSpaceDialog = lazy(() =>
  import("@/components/ExportSpaceDialog").then((module) => ({
    default: module.ExportSpaceDialog
  }))
)
const ImportSpaceDialog = lazy(() =>
  import("@/components/ImportSpaceDialog").then((module) => ({
    default: module.ImportSpaceDialog
  }))
)
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@/components/ui/tooltip"
import type { Space } from "@/lib/api"
import { spaceSettingsPath } from "@/lib/routes"
import { canManage, effectiveRole } from "@/lib/space"
import { useAuthStore } from "@/stores/auth"
import { useSpacesStore } from "@/stores/spaces"

/**
 * 侧栏顶部的空间切换器：列出当前用户可见的空间（后端已按成员资格过滤），
 * 底部固定「空间设置」（仅空间管理员 / 站点管理员）与「新建空间」（所有人可建）。
 * 切换空间后回首页，由 AppShell 按新空间重拉页面树。
 */
export function SpaceSwitcher({
  onNavigate,
  switchPath = () => "/",
  compact = false
}: {
  onNavigate?: () => void
  /**
   * 切换空间后去哪：缺省回首页（`/` → 当前空间的 `/s/<slug>`）。
   * 回收站这类系统页传自己的 slug 路径，切完留在同一页、由页面按新空间重拉列表。
   */
  switchPath?: (space: Space) => string
  /**
   * 收起态图标列只渲染图标 + tooltip（展开侧栏时由 IconColumn 提供 TooltipProvider）。
   */
  compact?: boolean
}) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const spaces = useSpacesStore((state) => state.spaces)
  const status = useSpacesStore((state) => state.status)
  const error = useSpacesStore((state) => state.error)
  const currentId = useSpacesStore((state) => state.currentId)
  const select = useSpacesStore((state) => state.select)
  const load = useSpacesStore((state) => state.load)
  const isSiteAdmin = useAuthStore((state) => state.user?.role === "admin")
  const current = spaces.find((space) => space.id === currentId) ?? null
  const currentRole = current ? effectiveRole(current, isSiteAdmin) : null

  const [createOpen, setCreateOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)

  const switchTo = (space: Space) => {
    if (space.id !== currentId) select(space.id)
    onNavigate?.()
    // 空间换了，首页会跳到新空间的第一页；系统页（回收站）按自己的 slug 路径留在原地
    navigate(switchPath(space))
  }

  if (status === "error" && spaces.length === 0) {
    if (compact) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("shell.spaces.switch")}
              onClick={() => void load()}
            >
              <Boxes
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right" align="center">
            {t("shell.spaces.loadFailed")}
          </TooltipContent>
        </Tooltip>
      )
    }
    return (
      <div className="mx-2 space-y-1 rounded-md border border-border px-2 py-2">
        <p className="text-[11px] text-muted-foreground">
          {t("shell.spaces.loadFailed")}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="w-full"
          onClick={() => void load()}
        >
          {t("common.retry")}
        </Button>
      </div>
    )
  }

  return (
    <div data-space-switcher className={compact ? "px-1 py-1" : "px-2 pb-2"}>
      <DropdownMenu>
        {compact ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t("shell.spaces.switch")}
                >
                  <Boxes
                    className="size-4 text-muted-foreground"
                    aria-hidden="true"
                  />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="right" align="center">
              {t("shell.spaces.switch")}
            </TooltipContent>
          </Tooltip>
        ) : (
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              aria-label={t("shell.spaces.switch")}
              title={error ?? undefined}
              className="h-auto w-full justify-between gap-1.5 px-2 py-1.5"
            >
              <Boxes
                className="size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1 truncate text-left text-[13px] font-medium">
                {current?.name ??
                  (status === "loading"
                    ? t("shell.spaces.loading")
                    : t("shell.spaces.none"))}
              </span>
              {current ? (
                <Badge variant="secondary" className="shrink-0 text-[10px]">
                  {t(`common.roles.${currentRole ?? "viewer"}`)}
                </Badge>
              ) : null}
              <ChevronsUpDown
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            </Button>
          </DropdownMenuTrigger>
        )}
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuLabel className="text-[11px] text-muted-foreground">
            {t("shell.spaces.switch")}
          </DropdownMenuLabel>
          {spaces.map((space) => {
            const active = space.id === currentId
            return (
              <DropdownMenuItem
                key={space.id}
                onSelect={() => switchTo(space)}
                className="gap-2"
              >
                <Check
                  className={cn(
                    "size-3.5 shrink-0",
                    active ? "opacity-100" : "opacity-0"
                  )}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">{space.name}</span>
                {space.isDefault ? (
                  <Badge variant="outline" className="text-[10px]">
                    {t("shell.spaces.default")}
                  </Badge>
                ) : null}
                <span className="shrink-0 text-[11px] text-muted-foreground">
                  {t(`common.roles.${effectiveRole(space, isSiteAdmin)}`)}
                </span>
              </DropdownMenuItem>
            )
          })}
          <DropdownMenuSeparator />
          {current && canManage(currentRole) ? (
            <>
              <DropdownMenuItem
                onSelect={() => {
                  onNavigate?.()
                  navigate(spaceSettingsPath(current.slug))
                }}
              >
                <Settings aria-hidden="true" />
                {t("shell.spaces.settings")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setExportOpen(true)}>
                <Download aria-hidden="true" />
                {t("shell.spaces.export")}
              </DropdownMenuItem>
            </>
          ) : null}
          <DropdownMenuItem onSelect={() => setImportOpen(true)}>
            <Upload aria-hidden="true" />
            {t("shell.spaces.import")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setCreateOpen(true)}>
            <Plus aria-hidden="true" />
            {t("shell.spaces.new")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <CreateSpaceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSuccess={() => onNavigate?.()}
      />
      {current && exportOpen ? (
        <Suspense fallback={null}>
          <ExportSpaceDialog
            spaceId={current.id}
            spaceName={current.name}
            spaceSlug={current.slug}
            open={exportOpen}
            onOpenChange={setExportOpen}
          />
        </Suspense>
      ) : null}
      {importOpen ? (
        <Suspense fallback={null}>
          <ImportSpaceDialog
            open={importOpen}
            onOpenChange={setImportOpen}
            onSuccess={() => onNavigate?.()}
          />
        </Suspense>
      ) : null}
    </div>
  )
}
