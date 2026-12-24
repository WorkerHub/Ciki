import type { Editor } from "@tiptap/core"
import { ArrowLeft, Eye, Save, X } from "lucide-react"
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react"
import { useTranslation } from "react-i18next"
import { useBlocker, useNavigate, useParams } from "react-router"
import { ArticleToc } from "@/components/ArticleToc"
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
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { LazyReadView } from "@/editor/LazyReadView"
import { useSpaceRole } from "@/hooks/useSpaceRole"
import {
  ApiError,
  describeApiError,
  type PageContentDetail,
  pagesApi
} from "@/lib/api"
import { parseContentJson } from "@/lib/content-json"
import {
  clearEditHandoff,
  type EditHandoff,
  peekEditHandoff
} from "@/lib/edit-handoff"
import { formatTime } from "@/lib/format"
import { pagePath, parseIdParam } from "@/lib/routes"
import { readScrollAnchor, restoreScrollAnchor } from "@/lib/scroll-anchor"
import { canEdit } from "@/lib/space"
import {
  areTocItemsEqual,
  extractToc,
  extractTocFromDoc,
  type TocItem
} from "@/lib/toc"
import { usePagesStore } from "@/stores/pages"
import { useSpacesStore } from "@/stores/spaces"

type EditorModule = typeof import("@/editor/Editor")

let cachedEditorModule: EditorModule | null = null
let editorModulePromise: Promise<EditorModule> | null = null

function loadEditorModule(): Promise<EditorModule> {
  if (cachedEditorModule) return Promise.resolve(cachedEditorModule)
  if (!editorModulePromise) {
    editorModulePromise = import("@/editor/Editor")
      .then((module) => {
        cachedEditorModule = module
        return module
      })
      .catch((err) => {
        // 失败时清掉缓存的 rejected Promise，允许后续重试重新拉取编辑器 chunk
        editorModulePromise = null
        throw err
      })
  }
  return editorModulePromise
}

const EDIT_TOC_THROTTLE_MS = 250
const ANCHOR_HIGHLIGHT_MS = 1000

/** 编辑器或正文 JSON 就绪前的只读占位视图：保持同版式与滚动位置，不闪断。 */
function PageEditPlaceholder({
  pageId,
  title,
  contentHtml
}: {
  pageId: number
  title: string
  contentHtml: string
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [contentRoot, setContentRoot] = useState<HTMLElement | null>(null)
  const toc = useMemo(() => extractToc(contentHtml), [contentHtml])
  const headingIds = useMemo(() => toc.map((item) => item.id), [toc])
  const anchorRestoredFor = useRef<number | null>(null)

  const handleReady = useCallback(
    (root: HTMLElement) => {
      setContentRoot(root)
      if (anchorRestoredFor.current === pageId) return
      anchorRestoredFor.current = pageId
      const anchor = readScrollAnchor(pageId)
      if (anchor) restoreScrollAnchor(root, anchor, 0)
    },
    [pageId]
  )

  return (
    <div className="space-y-3" data-edit-placeholder="">
      <header className="space-y-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => navigate(pagePath(pageId))}
          className="text-muted-foreground"
        >
          <ArrowLeft aria-hidden="true" />
          {t("page.edit.backToRead")}
        </Button>
        <h1 className="font-heading text-[1.75rem] leading-tight font-semibold tracking-tight text-balance break-words">
          {title.trim() || t("page.untitled")}
        </h1>
        <Separator />
      </header>

      {contentHtml.trim() ? (
        <div className="flex">
          <div
            data-readview-container=""
            className="min-w-0 flex-1 overflow-x-clip"
          >
            <Suspense
              fallback={
                <div className="wiki-content animate-pulse py-4">
                  <div className="h-6 w-1/3 rounded bg-muted/40 mb-4" />
                  <div className="h-4 w-full rounded bg-muted/30 mb-2" />
                </div>
              }
            >
              <LazyReadView
                html={contentHtml}
                headingIds={headingIds}
                onReady={handleReady}
                updateInPlace
                pageId={pageId}
                canWrite={false}
              />
            </Suspense>
          </div>
          <ArticleToc items={toc} contentRoot={contentRoot} />
        </div>
      ) : (
        <div className="min-h-[45vh] rounded-xl border border-border bg-card px-4 py-4 shadow-xs sm:px-6 sm:py-5" />
      )}
    </div>
  )
}

function EditWorkspace({
  editorMod,
  page,
  pageId,
  consumeHighlight
}: {
  editorMod: EditorModule
  page: PageContentDetail
  pageId: number
  consumeHighlight: () => boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const loadTree = usePagesStore((state) => state.load)
  const [title, setTitle] = useState(page.title)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [cancelOpen, setCancelOpen] = useState(false)
  const [savedAt, setSavedAt] = useState<string | null>(page.updatedAt)
  const [isPreview, setIsPreview] = useState(false)
  const [previewHtml, setPreviewHtml] = useState("")
  const [previewContentRoot, setPreviewContentRoot] =
    useState<HTMLElement | null>(null)
  const [editToc, setEditToc] = useState<TocItem[]>([])
  const [editContentRoot, setEditContentRoot] = useState<HTMLElement | null>(
    null
  )
  /** 显式放行离开（放弃修改、或保存按钮保存成功自动返回阅读）：blocker 不能再拦。 */
  const bypassBlocker = useRef(false)
  const editContainerRef = useRef<HTMLDivElement>(null)
  const editTocRef = useRef<TocItem[]>([])
  const tocTimerRef = useRef<number | null>(null)
  const anchorRestored = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const highlightCleanupRef = useRef<{
    root: HTMLElement
    onAnimationEnd: (event: AnimationEvent) => void
    editor: Editor
  } | null>(null)

  const clearHighlight = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    if (highlightCleanupRef.current) {
      const {
        root,
        onAnimationEnd,
        editor: targetEditor
      } = highlightCleanupRef.current
      root.removeEventListener("animationend", onAnimationEnd)
      editorMod.setAnchorHighlightBlock(targetEditor, null)
      highlightCleanupRef.current = null
    }
  }, [editorMod])

  useEffect(() => clearHighlight, [clearHighlight])

  const previewToc = useMemo(() => extractToc(previewHtml), [previewHtml])
  const previewHeadingIds = useMemo(
    () => previewToc.map((item) => item.id),
    [previewToc]
  )

  const editor = editorMod.useWikiEditor({
    contentJson: page.contentJson,
    onUpdate: () => setDirty(true),
    onError: setSaveError
  })

  const getEditorScrollInset = useCallback(() => {
    return (
      editContainerRef.current?.querySelector<HTMLElement>(
        "[data-editor-sticky-bar]"
      )?.offsetHeight ?? 0
    )
  }, [])

  const syncEditorToc = useCallback((instance: Editor) => {
    if (instance.isDestroyed) return
    const next = extractTocFromDoc(instance.state.doc)
    if (!areTocItemsEqual(editTocRef.current, next)) {
      editTocRef.current = next
      setEditToc(next)
    }
  }, [])

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setEditContentRoot(null)
      return
    }
    const root = editor.view.dom as HTMLElement
    syncEditorToc(editor)
    setEditContentRoot(root)

    const handleUpdate = () => {
      if (tocTimerRef.current !== null) return
      tocTimerRef.current = window.setTimeout(() => {
        tocTimerRef.current = null
        syncEditorToc(editor)
      }, EDIT_TOC_THROTTLE_MS)
    }

    editor.on("update", handleUpdate)
    return () => {
      editor.off("update", handleUpdate)
      if (tocTimerRef.current !== null) {
        window.clearTimeout(tocTimerRef.current)
        tocTimerRef.current = null
      }
    }
  }, [editor, syncEditorToc])

  // 从阅读页进来时按记下的锚点落回原处（每次载入只做一次），并仅对「从阅读态点修改进入」触发一次块高亮。
  useEffect(() => {
    if (!editor || editor.isDestroyed || !editor.view.dom.isConnected) return
    if (anchorRestored.current === page.id) return
    const expected = parseContentJson(page.contentJson)?.content?.length ?? 0
    if (expected > 0 && editor.state.doc.childCount !== expected) return
    anchorRestored.current = page.id
    const anchor = readScrollAnchor(page.id)
    const shouldHighlight = consumeHighlight()
    if (!anchor) return
    const restored = restoreScrollAnchor(
      editor.view.dom,
      anchor,
      getEditorScrollInset()
    )
    if (!restored || !shouldHighlight) return
    if (
      anchor.blockIndex < 0 ||
      anchor.blockIndex >= editor.state.doc.childCount
    ) {
      return
    }
    clearHighlight()
    const root = editor.view.dom as HTMLElement
    const onAnimationEnd = (event: AnimationEvent) => {
      if (!event.animationName || event.animationName === "wiki-anchor-flash") {
        clearHighlight()
      }
    }
    root.addEventListener("animationend", onAnimationEnd)
    highlightCleanupRef.current = { root, onAnimationEnd, editor }
    editorMod.setAnchorHighlightBlock(editor, anchor.blockIndex)
    highlightTimerRef.current = window.setTimeout(
      clearHighlight,
      ANCHOR_HIGHLIGHT_MS
    )
  }, [
    editor,
    editorMod,
    page,
    clearHighlight,
    consumeHighlight,
    getEditorScrollInset
  ])

  const enterPreview = useCallback(() => {
    if (!editor) return
    setPreviewHtml(editor.getHTML())
    setIsPreview(true)
  }, [editor])

  const backToEdit = useCallback(() => {
    setIsPreview(false)
  }, [])

  const ready = Boolean(editor)

  const save = useCallback(async (): Promise<boolean> => {
    if (!editor || saving) return false
    setSaving(true)
    setSaveError("")
    try {
      const payload = editorMod.editorPayload(editor)
      const updated = await pagesApi.update(pageId, {
        title: title.trim() || t("page.untitled"),
        ...payload
      })
      setDirty(false)
      setSavedAt(updated.updatedAt)
      await loadTree()
      return true
    } catch (error) {
      setSaveError(describeApiError(error))
      return false
    } finally {
      setSaving(false)
    }
  }, [editor, editorMod, pageId, saving, title, loadTree, t])

  /** 取消编辑：没改动就直接回阅读态；有未保存改动先问一句，不自己丢内容。 */
  const cancelEdit = useCallback(() => {
    if (dirty) {
      setCancelOpen(true)
      return
    }
    navigate(pagePath(pageId))
  }, [dirty, navigate, pageId])

  /** 确认放弃：不发保存请求、不生成版本，直接回阅读态（位置由阅读页的锚点恢复）。 */
  const discardChanges = useCallback(() => {
    setCancelOpen(false)
    bypassBlocker.current = true
    navigate(pagePath(pageId))
  }, [navigate, pageId])

  /** 保存按钮：保存成功后自动返回阅读模式；保存失败留编辑模式并显示报错。 */
  const handleSave = useCallback(async () => {
    const ok = await save()
    if (ok) {
      bypassBlocker.current = true
      navigate(pagePath(pageId))
    }
  }, [pageId, save, navigate])

  // 页面加载完成前不挂 Ctrl/⌘+S：否则会把空文档写回页面
  useEffect(() => {
    if (!ready) return
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault()
        void save()
      }
    }
    window.addEventListener("keydown", handler)
    return () => window.removeEventListener("keydown", handler)
  }, [ready, save])

  useEffect(() => {
    if (!dirty) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", handler)
    return () => window.removeEventListener("beforeunload", handler)
  }, [dirty])

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      !bypassBlocker.current &&
      dirty &&
      currentLocation.pathname !== nextLocation.pathname
  )

  return (
    <div className="space-y-3">
      {/* 编辑态顶栏与编辑器 */}
      <div ref={editContainerRef} className="space-y-3" hidden={isPreview}>
        <header className="space-y-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => navigate(pagePath(pageId))}
            className="text-muted-foreground"
          >
            <ArrowLeft aria-hidden="true" />
            {t("page.edit.backToRead")}
          </Button>
          <Input
            value={title}
            onChange={(event) => {
              setTitle(event.target.value)
              setDirty(true)
            }}
            aria-label={t("page.edit.titleLabel")}
            name="page-title"
            maxLength={255}
            placeholder={t("page.edit.titlePlaceholder")}
            className="h-auto border-0 bg-transparent px-0 font-heading text-[1.75rem] font-semibold tracking-tight shadow-none focus-visible:ring-0 md:text-[1.75rem] dark:bg-transparent"
          />
          <Separator />
          <p className="text-[11px] text-muted-foreground">
            {t("page.edit.styleHint")}
          </p>
        </header>

        {/* 正文列 + 右侧索引轨（与阅读态同一版式）；预览切走时卸载编辑侧 TOC，保证同一时刻只留一份。 */}
        <div className="flex">
          <div className="min-w-0 flex-1 overflow-x-clip">
            {/* 全页唯一的保存入口：状态与按钮都在吸顶工具条的行尾，长文滚到哪儿都能存。 */}
            <editorMod.WikiEditorSurface
              editor={editor}
              error={saveError}
              onError={setSaveError}
              currentPageId={pageId}
              actions={
                <>
                  <span
                    className="whitespace-nowrap text-xs text-muted-foreground"
                    aria-live="polite"
                  >
                    {saving
                      ? t("page.edit.saving")
                      : dirty
                        ? t("page.edit.unsaved")
                        : savedAt
                          ? t("page.edit.savedAt", {
                              time: formatTime(savedAt)
                            })
                          : ""}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={cancelEdit}
                    disabled={saving}
                  >
                    <X aria-hidden="true" />
                    {t("common.cancel")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={enterPreview}
                    disabled={saving || !ready}
                  >
                    <Eye aria-hidden="true" />
                    {t("page.edit.preview")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleSave()}
                    disabled={saving || !ready}
                  >
                    <Save aria-hidden="true" />
                    {t("common.save")}
                  </Button>
                </>
              }
            />
          </div>
          {!isPreview ? (
            <ArticleToc
              items={editToc}
              contentRoot={editContentRoot}
              getScrollInset={getEditorScrollInset}
            />
          ) : null}
        </div>
      </div>

      {/* 预览态 */}
      {isPreview ? (
        <div className="space-y-4" data-page-preview="">
          <div
            data-editor-sticky-bar=""
            className="sticky top-0 z-30 bg-background pt-2"
          >
            <div
              role="toolbar"
              aria-label={t("page.edit.previewToolbar")}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-1.5"
            >
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={backToEdit}
                disabled={saving}
              >
                <ArrowLeft aria-hidden="true" />
                {t("page.edit.backToEdit")}
              </Button>

              <div className="flex items-center gap-2">
                <span
                  className="whitespace-nowrap text-xs text-muted-foreground"
                  aria-live="polite"
                >
                  {saving
                    ? t("page.edit.saving")
                    : dirty
                      ? t("page.edit.unsaved")
                      : savedAt
                        ? t("page.edit.savedAt", { time: formatTime(savedAt) })
                        : ""}
                </span>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleSave()}
                  disabled={saving || !ready}
                >
                  <Save aria-hidden="true" />
                  {t("common.save")}
                </Button>
              </div>
            </div>
            {saveError ? (
              <p
                role="alert"
                className="mt-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {saveError}
              </p>
            ) : null}
          </div>

          <header className="space-y-2">
            <h1 className="font-heading text-[1.75rem] font-semibold tracking-tight md:text-[1.75rem]">
              {title.trim() || t("page.untitled")}
            </h1>
            <Separator />
          </header>

          {previewHtml.trim() ? (
            <div className="flex">
              <div className="min-w-0 flex-1">
                <Suspense
                  fallback={
                    <div className="wiki-content animate-pulse py-4">
                      <div className="h-6 w-1/3 rounded bg-muted/40 mb-4" />
                      <div className="h-4 w-full rounded bg-muted/30 mb-2" />
                    </div>
                  }
                >
                  <LazyReadView
                    html={previewHtml}
                    headingIds={previewHeadingIds}
                    onReady={setPreviewContentRoot}
                    pageId={pageId}
                    canWrite={false}
                  />
                </Suspense>
              </div>
              <ArticleToc items={previewToc} contentRoot={previewContentRoot} />
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
              <p className="text-sm text-muted-foreground">
                {t("page.view.empty.body")}
              </p>
            </div>
          )}
        </div>
      ) : null}

      <AlertDialog open={blocker.state === "blocked"}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("page.edit.leaveDialog.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("page.edit.leaveDialog.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {saveError ? (
            <p role="alert" className="text-xs text-destructive">
              {saveError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => blocker.reset?.()}>
              {t("page.edit.leaveDialog.stay")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={saving}
              onClick={async (event) => {
                // 先阻止 Radix 同步关闭对话框，保存成功后再放行离开，失败则留在对话框内展示错误
                event.preventDefault()
                const saved = await save()
                if (!saved) return
                blocker.proceed?.()
              }}
            >
              {t("page.edit.leaveDialog.saveAndLeave")}
            </AlertDialogAction>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => blocker.proceed?.()}
            >
              {t("page.edit.leaveDialog.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 取消编辑的二次确认：只问这一句，不写说明文字（UI 极简口径）。 */}
      <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <AlertDialogContent aria-describedby={undefined}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("page.edit.cancelDialog.title")}
            </AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t("page.edit.cancelDialog.keepEditing")}
            </AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={discardChanges}>
              {t("page.edit.cancelDialog.discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/** 编辑页：标题 + 正文，Ctrl/⌘+S 保存，未保存离开要确认（规格 §2）。 */
export function PageEdit() {
  const { t } = useTranslation()
  const params = useParams<{ pageId: string }>()
  const pageId = parseIdParam(params.pageId)
  const navigate = useNavigate()
  const spaces = useSpacesStore((state) => state.spaces)
  const spacesStatus = useSpacesStore((state) => state.status)
  const currentSpaceId = useSpacesStore((state) => state.currentId)
  const selectSpace = useSpacesStore((state) => state.select)
  const [trackedPageId, setTrackedPageId] = useState(pageId)
  const [handoff, setHandoff] = useState<EditHandoff | null>(() =>
    pageId !== null ? peekEditHandoff(pageId) : null
  )
  const fromReadHighlightRef = useRef(Boolean(handoff?.fromRead))
  if (trackedPageId !== pageId) {
    const nextHandoff = pageId !== null ? peekEditHandoff(pageId) : null
    setTrackedPageId(pageId)
    setHandoff(nextHandoff)
  }

  useEffect(() => {
    fromReadHighlightRef.current = Boolean(handoff?.fromRead)
  }, [handoff])

  const [editorMod, setEditorMod] = useState<EditorModule | null>(
    () => cachedEditorModule
  )
  const [editorLoadError, setEditorLoadError] = useState("")
  const [page, setPage] = useState<PageContentDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState("")
  const [reloadToken, setReloadToken] = useState(0)
  const [notFound, setNotFound] = useState(false)
  const role = useSpaceRole(page?.spaceId)
  // 空间列表还在路上时角色未知，先别判只读：否则直链/刷新会闪一下「只读成员」
  const readOnly = page !== null && spacesStatus !== "loading" && !canEdit(role)
  const syncedPage = useRef<number | null>(null)

  useEffect(() => () => clearEditHandoff(), [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadToken 触发重试重新拉取编辑器 chunk
  useEffect(() => {
    if (editorMod) return
    let alive = true
    setEditorLoadError("")
    void loadEditorModule()
      .then((mod) => {
        if (alive) setEditorMod(mod)
      })
      .catch((error) => {
        if (alive) setEditorLoadError(describeApiError(error))
      })
    return () => {
      alive = false
    }
  }, [editorMod, reloadToken])

  const consumeHighlight = useCallback(() => {
    const active = fromReadHighlightRef.current
    fromReadHighlightRef.current = false
    return active
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadToken 只是「重新加载」的触发器
  useEffect(() => {
    if (pageId === null) {
      // 非数字 id：不发请求，直接落到「页面不存在」
      setPage(null)
      setLoading(false)
      setNotFound(true)
      return
    }
    let alive = true
    // 换页先把旧页状态清干净：避免把 A 的正文/标题写进 B
    setPage(null)
    setLoadError("")
    setNotFound(false)
    setLoading(true)
    pagesApi
      .getForEditor(pageId)
      .then((detail) => {
        if (!alive) return
        setPage(detail)
      })
      .catch((error: unknown) => {
        if (!alive) return
        if (error instanceof ApiError && error.status === 404) setNotFound(true)
        else setLoadError(describeApiError(error))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [pageId, reloadToken])

  // 直链进来时空间跟着页面走（与阅读页同一口径），每个页面只同步一次
  useEffect(() => {
    if (!page || spacesStatus !== "ready") return
    if (!spaces.some((space) => space.id === page.spaceId)) return
    if (syncedPage.current === page.id) return
    syncedPage.current = page.id
    if (page.spaceId !== currentSpaceId) selectSpace(page.spaceId)
  }, [page, spaces, spacesStatus, currentSpaceId, selectSpace])

  if (notFound) {
    return (
      <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
        <p className="text-sm text-muted-foreground">
          {t("page.edit.notFound")}
        </p>
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          onClick={() => navigate("/")}
        >
          {t("page.backHome")}
        </Button>
      </div>
    )
  }

  // 加载失败（正文或编辑器 chunk 加载失败）：给重试入口，绝不渲染一个空编辑器或永久卡死
  if (
    (!loading && (!page || pageId === null || page.id !== pageId)) ||
    (!editorMod && Boolean(editorLoadError))
  ) {
    return (
      <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
        <p role="alert" className="text-sm text-destructive">
          {editorLoadError || loadError || t("page.loadFailed")}
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("page.edit.loadGuard")}
        </p>
        <div className="mt-3 flex justify-center gap-2">
          <Button
            size="sm"
            onClick={() => {
              fromReadHighlightRef.current = false
              setHandoff(null)
              setReloadToken((value) => value + 1)
            }}
          >
            {t("page.edit.reload")}
          </Button>
          <Button size="sm" variant="outline" onClick={() => navigate("/")}>
            {t("page.backHome")}
          </Button>
        </div>
      </div>
    )
  }

  // 只读空间：不挂编辑器，只给一句说明和返回阅读的入口
  if (readOnly && page) {
    return (
      <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
        <p className="text-sm text-muted-foreground">
          {t("page.edit.readOnly")}
        </p>
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          onClick={() => navigate(pagePath(page.id))}
        >
          {t("page.edit.backToRead")}
        </Button>
      </div>
    )
  }

  const activeReady = Boolean(
    editorMod &&
      page &&
      pageId !== null &&
      page.id === pageId &&
      !loading &&
      spacesStatus !== "loading"
  )

  if (!activeReady) {
    // 从阅读态进入或数据已到位但编辑器分包仍在加载时，用只读 ReadView 原地占位
    const placeholderSource =
      (spacesStatus !== "loading" && page ? page : null) ?? handoff
    if (placeholderSource && pageId !== null) {
      return (
        <PageEditPlaceholder
          pageId={pageId}
          title={placeholderSource.title}
          contentHtml={placeholderSource.contentHtml}
        />
      )
    }
    // 空间列表还在路上或冷启动直访且暂无正文时保留骨架屏，避免闪出只读或空编辑器
    return (
      <div className="space-y-4" role="status" aria-label={t("page.loading")}>
        <div className="h-8 w-1/3 animate-pulse rounded bg-muted" />
        <div className="h-64 animate-pulse rounded-xl bg-muted/60" />
      </div>
    )
  }

  if (!editorMod || !page || pageId === null) return null

  return (
    <EditWorkspace
      key={page.id}
      editorMod={editorMod}
      page={page}
      pageId={pageId}
      consumeHighlight={consumeHighlight}
    />
  )
}
