import { Empty } from "@cloudflare/kumo/components/empty"
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  type DragMoveEvent,
  DragOverlay,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors
} from "@dnd-kit/core"
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy
} from "@dnd-kit/sortable"
import { FilePlus2, GripVertical } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate, useParams } from "react-router"
import { CreatePageDialog } from "@/components/CreatePageDialog"
import { MovePageDialog } from "@/components/MovePageDialog"
import { PageTreeRow, type TreeRowAction } from "@/components/PageTreeRow"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useSpaceRole } from "@/hooks/useSpaceRole"
import { describeApiError } from "@/lib/api"
import { pageEditPath, pagePath, parseIdParam } from "@/lib/routes"
import { canEdit } from "@/lib/space"
import {
  findNode,
  dropFromDragEnd,
  dropPreview,
  type DropPreview,
  flattenVisible,
  projectDrop,
  siblingsOf,
  type TreeRow
} from "@/lib/tree"
import { usePagesStore } from "@/stores/pages"
import { useSpacesStore } from "@/stores/spaces"

/** 侧边栏页面树：展开/收起、点击进页面、拖动只保留同级排序（改层级走「移动」对话框）、行内菜单做增删改。 */
export function PageTree({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const params = useParams<{ pageId?: string }>()
  const activePageId = parseIdParam(params.pageId)
  const tree = usePagesStore((state) => state.tree)
  const loading = usePagesStore((state) => state.loading)
  const error = usePagesStore((state) => state.error)
  const loadTree = usePagesStore((state) => state.load)
  const currentSpaceId = useSpacesStore((state) => state.currentId)
  const spaces = useSpacesStore((state) => state.spaces)
  const spaceName =
    spaces.find((space) => space.id === currentSpaceId)?.name ?? null
  const readOnly = !canEdit(useSpaceRole(currentSpaceId))
  const expanded = usePagesStore((state) => state.expanded)
  const toggle = usePagesStore((state) => state.toggle)
  const expandTo = usePagesStore((state) => state.expandTo)
  const movePage = usePagesStore((state) => state.movePage)
  const removePage = usePagesStore((state) => state.removePage)
  const renamePage = usePagesStore((state) => state.renamePage)

  const expandedSet = useMemo(() => new Set(expanded), [expanded])
  const rows = useMemo(
    () => flattenVisible(tree, expandedSet),
    [tree, expandedSet]
  )
  // 预计算每个父节点下的同级列表，避免渲染与拖拽每帧在 rows.map 内重复 O(N^2 log N) 遍历排序。
  const siblingsByParent = useMemo(() => {
    const map = new Map<number | null, ReturnType<typeof siblingsOf>>()
    for (const row of rows) {
      if (!map.has(row.parentId)) {
        map.set(row.parentId, siblingsOf(tree, row.parentId))
      }
    }
    return map
  }, [tree, rows])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [preview, setPreview] = useState<DropPreview | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createParent, setCreateParent] = useState<TreeRow | null>(null)
  const [renameTarget, setRenameTarget] = useState<TreeRow | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<TreeRow | null>(null)
  const [moveTarget, setMoveTarget] = useState<TreeRow | null>(null)
  const [renameValue, setRenameValue] = useState("")
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState("")
  /** 移动成功后要提示的目标空间名；存名字而不是拼好的句子，切语言时提示跟着变。 */
  const [movedTo, setMovedTo] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const scrollTargetRef = useRef<number | null>(null)
  const locatedTargetRef = useRef<{
    spaceId: number | null
    pageId: number
  } | null>(null)

  // 定位当前文档：首次加载、路由切换至新文档、或切换空间时执行一次祖先全展开与滚动定位；
  // 同一文档停留期间，树的后续变化（拖动排序、移动、改名、增删、写后重拉）不再次弹开祖先，保持用户手动收起状态。
  // 树异步加载兜底：路由先到而节点尚未进树时，等树到位后再补定位一次并记下标识。
  useEffect(() => {
    if (activePageId === null) {
      locatedTargetRef.current = null
      return
    }
    // 空间或文档变化时立即使旧标识失效，确保切空间（包括回切同空间同一文档）或换文档后重新执行展开定位
    if (
      locatedTargetRef.current &&
      (locatedTargetRef.current.spaceId !== currentSpaceId ||
        locatedTargetRef.current.pageId !== activePageId)
    ) {
      locatedTargetRef.current = null
    }
    if (
      locatedTargetRef.current?.spaceId === currentSpaceId &&
      locatedTargetRef.current?.pageId === activePageId
    ) {
      return
    }
    if (loading) return
    if (!findNode(tree, activePageId)) return

    expandTo(activePageId)

    const immediateEl = treeRef.current?.querySelector<HTMLElement>(
      `[data-tree-row="${activePageId}"]`
    )
    if (immediateEl) {
      immediateEl.scrollIntoView({ block: "nearest" })
      scrollTargetRef.current = null
    } else {
      scrollTargetRef.current = activePageId
    }
    locatedTargetRef.current = { spaceId: currentSpaceId, pageId: activePageId }
  }, [activePageId, currentSpaceId, tree, loading, expandTo])

  useEffect(() => {
    if (scrollTargetRef.current === null) return
    const id = scrollTargetRef.current
    const rowEl = treeRef.current?.querySelector<HTMLElement>(
      `[data-tree-row="${id}"]`
    )
    if (rowEl) {
      rowEl.scrollIntoView({ block: "nearest" })
      scrollTargetRef.current = null
    }
  })

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )

  const activeRow = rows.find((row) => row.id === activeId) ?? null

  const openCreate = (parent: TreeRow | null) => {
    setCreateParent(parent)
    setCreateOpen(true)
  }

  const openPage = (row: TreeRow) => {
    expandTo(row.id)
    navigate(pagePath(row.id))
    onNavigate?.()
  }

  const moveBy = async (row: TreeRow, delta: number) => {
    const siblings = siblingsOf(tree, row.parentId)
    const index = siblings.findIndex((sibling) => sibling.id === row.id)
    const next = index + delta
    if (index < 0 || next < 0 || next >= siblings.length) return
    setActionError("")
    try {
      await movePage(row.id, row.parentId, next)
    } catch (error) {
      setActionError(describeApiError(error))
    }
  }

  const handleAction = (row: TreeRow, action: TreeRowAction) => {
    if (readOnly) return
    setActionError("")
    setMovedTo(null)
    switch (action) {
      case "add-child":
        openCreate(row)
        break
      case "rename":
        setRenameValue(row.title)
        setRenameTarget(row)
        break
      case "move":
        setMoveTarget(row)
        break
      case "delete":
        setDeleteTarget(row)
        break
      case "move-up":
        void moveBy(row, -1)
        break
      case "move-down":
        void moveBy(row, 1)
        break
      default:
        break
    }
  }

  /**
   * 拖动中的落点预览：位移与目标全部从事件上取，不使用可能尚未提交的 state。
   * onDragMove 与 onDragOver 共用：光标在原地划进另一行、或横向微调时预览都跟得上。
   */
  const trackDrop = (event: DragMoveEvent) => {
    if (!event.over) {
      setPreview(null)
      return
    }
    const target = projectDrop(
      rows,
      Number(event.active.id),
      Number(event.over.id)
    )
    setPreview(dropPreview(rows, Number(event.active.id), target))
  }

  const handleDragStart = (event: DragStartEvent) => {
    setActiveId(Number(event.active.id))
    setPreview(null)
  }

  const handleDragEnd = async (event: DragEndEvent) => {
    const active = Number(event.active.id)
    const target = dropFromDragEnd(rows, event)
    setActiveId(null)
    setPreview(null)
    if (!target || readOnly) return
    setActionError("")
    try {
      await movePage(active, target.parentId, target.sortOrder)
    } catch (error) {
      setActionError(describeApiError(error))
    }
  }

  const content = error ? (
    <div
      role="alert"
      className="mx-2 space-y-1.5 rounded-md bg-destructive/10 px-2 py-1.5 text-xs text-destructive"
    >
      <p>{error}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => void loadTree(currentSpaceId)}
      >
        {t("common.retry")}
      </Button>
    </div>
  ) : loading && rows.length === 0 ? (
    <div
      className="space-y-2 p-2"
      role="status"
      aria-label={t("shell.tree.loading")}
    >
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="h-6 animate-pulse rounded bg-muted" />
      ))}
    </div>
  ) : tree.length === 0 ? (
    <Empty
      icon={<FilePlus2 />}
      title={
        spaceName
          ? t("shell.tree.emptyNamed", { spaceName })
          : t("shell.tree.empty")
      }
      description={
        readOnly ? t("shell.tree.emptyReadOnly") : t("shell.tree.emptyHint")
      }
      contents={
        readOnly ? undefined : (
          <Button size="sm" variant="outline" onClick={() => openCreate(null)}>
            <FilePlus2 aria-hidden="true" />
            {t("shell.newPage")}
          </Button>
        )
      }
    />
  ) : null

  return (
    <div ref={treeRef} className="flex min-h-0 flex-col gap-1">
      {actionError ? (
        <p
          role="alert"
          className="mx-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
        >
          {actionError}
        </p>
      ) : null}
      {movedTo ? (
        <p
          role="status"
          className="mx-2 rounded bg-muted px-2 py-1 text-xs text-muted-foreground"
        >
          {t("shell.tree.movedTo", { name: movedTo })}
        </p>
      ) : null}
      {content}
      {tree.length > 0 ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragMove={trackDrop}
          onDragOver={trackDrop}
          onDragEnd={handleDragEnd}
          onDragCancel={() => {
            setActiveId(null)
            setPreview(null)
          }}
        >
          <SortableContext
            items={rows.map((row) => row.id)}
            strategy={verticalListSortingStrategy}
          >
            <ul className="space-y-px">
              {rows.map((row) => {
                const siblings = siblingsByParent.get(row.parentId) ?? []
                const index = siblings.findIndex(
                  (sibling) => sibling.id === row.id
                )
                return (
                  <PageTreeRow
                    key={row.id}
                    row={row}
                    readOnly={readOnly}
                    expanded={expandedSet.has(row.id)}
                    active={activePageId === row.id}
                    canMoveUp={index > 0}
                    canMoveDown={index >= 0 && index < siblings.length - 1}
                    dropLine={
                      preview?.beforeId === row.id
                        ? { position: "before", depth: preview.depth }
                        : preview?.afterId === row.id
                          ? { position: "after", depth: preview.depth }
                          : undefined
                    }
                    onToggle={() => toggle(row.id)}
                    onOpen={() => openPage(row)}
                    onAction={(action) => handleAction(row, action)}
                  />
                )
              })}
            </ul>
          </SortableContext>
          <DragOverlay dropAnimation={null}>
            {activeRow ? (
              <div className="flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1.5 text-[13px] shadow-md">
                <GripVertical
                  className="size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="truncate">{activeRow.title}</span>
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
      ) : null}

      {/* 弹窗放在提前返回之外：空树状态下「新建页面」也要能打开它 */}
      <CreatePageDialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open)
          if (!open) setCreateParent(null)
        }}
        parentId={createParent?.id ?? null}
        parentTitle={createParent?.title}
        onCreated={(page) => navigate(pageEditPath(page.id))}
      />

      <MovePageDialog
        pageId={moveTarget?.id ?? 0}
        pageTitle={moveTarget?.title ?? ""}
        parentId={moveTarget?.parentId ?? null}
        sourceSpaceId={currentSpaceId ?? 0}
        open={moveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setMoveTarget(null)
        }}
        onMoved={(targetSpaceId) => {
          // 同空间改父页面：树已重拉，不需要「已移动到某空间」的提示
          if (targetSpaceId !== currentSpaceId) {
            const name =
              spaces.find((space) => space.id === targetSpaceId)?.name ??
              t("shell.tree.targetSpace")
            setMovedTo(name)
          }
          if (activePageId === moveTarget?.id) navigate("/")
          setMoveTarget(null)
        }}
      />

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("shell.tree.renameTitle")}</DialogTitle>
            <DialogDescription>{t("shell.tree.renameHint")}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={async (event) => {
              event.preventDefault()
              if (!renameTarget) return
              const value = renameValue.trim()
              if (!value) return
              setBusy(true)
              try {
                await renamePage(renameTarget.id, value)
                setRenameTarget(null)
              } catch (error) {
                setActionError(describeApiError(error))
              } finally {
                setBusy(false)
              }
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="rename-page-title">
                {t("shell.tree.titleLabel")}
              </Label>
              <Input
                id="rename-page-title"
                name="page-title"
                autoFocus
                value={renameValue}
                maxLength={255}
                onChange={(event) => setRenameValue(event.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setRenameTarget(null)}
              >
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={busy}>
                {t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle
              title={t("shell.tree.deleteTitle", {
                title: deleteTarget?.title
              })}
            >
              {t("shell.tree.deleteTitle", { title: deleteTarget?.title })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("shell.tree.deleteHint")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (!deleteTarget) return
                setBusy(true)
                try {
                  await removePage(deleteTarget.id)
                  if (activePageId === deleteTarget.id) navigate("/")
                  setDeleteTarget(null)
                } catch (error) {
                  setActionError(describeApiError(error))
                } finally {
                  setBusy(false)
                }
              }}
            >
              {t("shell.tree.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
