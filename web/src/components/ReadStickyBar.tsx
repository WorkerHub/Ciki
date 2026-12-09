import { Pencil, RefreshCw } from "lucide-react"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router"
import { Button } from "@/components/ui/button"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from "@/components/ui/tooltip"
import { pageEditPath } from "@/lib/routes"
import { findScrollParent } from "@/lib/scroll-anchor"
import { cn } from "@/lib/utils"

const SCROLL_DIRECTION_THRESHOLD = 6
const FALLBACK_SHOW_SCROLL_TOP = 120

export interface ReadStickyBarProps {
  title: string
  pageId: number
  canWrite: boolean
  onEditClick?: (inset: number) => void
  onRefresh?: () => void
  refreshing?: boolean
  contentRoot?: HTMLElement | null
  headerElement?: HTMLElement | null
  scrollContainer?: HTMLElement | null
}

function resolveScrollContainer(
  contentRoot?: HTMLElement | null,
  scrollContainer?: HTMLElement | null,
  headerElement?: HTMLElement | null,
  fallbackNode?: HTMLElement | null
): HTMLElement | null {
  if (scrollContainer) return scrollContainer
  for (const node of [contentRoot, headerElement, fallbackNode]) {
    if (!node) continue
    const selfOverflow = getComputedStyle(node).overflowY
    if (selfOverflow === "auto" || selfOverflow === "scroll") return node
    const parent = findScrollParent(node)
    if (parent) return parent
  }
  return null
}

/**
 * 读态上滑冻结菜单栏：滚过原页首后上滑时在内容区顶部浮现（零占位），
 * 仅展示截断标题与「编辑」入口；下滑或回到页首视口内即收起。
 */
export function ReadStickyBar({
  title,
  pageId,
  canWrite,
  onEditClick,
  onRefresh,
  refreshing,
  contentRoot,
  headerElement,
  scrollContainer
}: ReadStickyBarProps) {
  const { t } = useTranslation()
  const reduceMotion = useReducedMotion()
  const markerRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const scrollRootRef = useRef<HTMLElement | null>(null)
  const lastTopRef = useRef(0)
  const accumulatedDeltaRef = useRef(0)

  useEffect(() => {
    const scrollRoot = resolveScrollContainer(
      contentRoot,
      scrollContainer,
      headerElement,
      markerRef.current
    )
    scrollRootRef.current = scrollRoot
    accumulatedDeltaRef.current = 0

    if (!scrollRoot) {
      lastTopRef.current = 0
      setVisible(false)
      return
    }

    const clampTop = (root: HTMLElement) => {
      const maxScrollTop = Math.max(0, root.scrollHeight - root.clientHeight)
      return {
        maxScrollTop,
        clampedTop: Math.min(Math.max(0, root.scrollTop), maxScrollTop)
      }
    }

    lastTopRef.current = clampTop(scrollRoot).clampedTop
    setVisible(false)

    let frame = 0
    let pending = false

    const measure = () => {
      const root = scrollRootRef.current
      if (!root) {
        setVisible(false)
        return
      }
      const { maxScrollTop, clampedTop } = clampTop(root)
      if (maxScrollTop <= 0) {
        lastTopRef.current = clampedTop
        accumulatedDeltaRef.current = 0
        setVisible(false)
        return
      }

      let isPastHeader = clampedTop > FALLBACK_SHOW_SCROLL_TOP
      if (headerElement?.isConnected) {
        const headerRect = headerElement.getBoundingClientRect()
        const rootRect = root.getBoundingClientRect()
        if (headerRect.height > 0 && rootRect.height > 0) {
          isPastHeader = headerRect.bottom <= rootRect.top
        }
      }

      const delta = clampedTop - lastTopRef.current
      lastTopRef.current = clampedTop

      if (!isPastHeader) {
        accumulatedDeltaRef.current = 0
        setVisible(false)
        return
      }

      if (delta === 0) return

      if (
        (delta > 0 && accumulatedDeltaRef.current < 0) ||
        (delta < 0 && accumulatedDeltaRef.current > 0)
      ) {
        accumulatedDeltaRef.current = delta
      } else {
        accumulatedDeltaRef.current += delta
      }

      if (accumulatedDeltaRef.current <= -SCROLL_DIRECTION_THRESHOLD) {
        setVisible(true)
      } else if (accumulatedDeltaRef.current >= SCROLL_DIRECTION_THRESHOLD) {
        setVisible(false)
      }
    }

    const schedule = () => {
      if (pending) return
      pending = true
      if (typeof window.requestAnimationFrame !== "function") {
        pending = false
        measure()
        return
      }
      frame = window.requestAnimationFrame(() => {
        pending = false
        frame = 0
        measure()
      })
    }

    scrollRoot.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule, { passive: true })

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        schedule()
      })
      resizeObserver.observe(scrollRoot)
      if (contentRoot) resizeObserver.observe(contentRoot)
    }

    return () => {
      scrollRoot.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
      resizeObserver?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [contentRoot, scrollContainer, headerElement])

  return (
    <>
      <span ref={markerRef} className="sr-only" aria-hidden="true" />
      <div className="sticky top-0 z-30 h-0 overflow-visible pointer-events-none">
        <AnimatePresence>
          {visible && (
            <motion.div
              ref={barRef}
              initial={reduceMotion ? false : { opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                reduceMotion
                  ? undefined
                  : { opacity: 0, y: -8, pointerEvents: "none" }
              }
              transition={{ duration: 0.16, ease: "easeOut" }}
              className="pointer-events-auto bg-background pt-2"
            >
              <section
                aria-label={t("page.view.stickyBar")}
                data-read-sticky-bar=""
                className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-1.5 shadow-sm"
              >
                <span
                  className="min-w-0 flex-1 truncate font-heading text-sm font-semibold text-foreground"
                  title={title}
                >
                  {title}
                </span>
                <div className="flex shrink-0 items-center gap-1.5">
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon-sm"
                          variant="outline"
                          aria-label={t("page.view.refresh")}
                          aria-busy={refreshing}
                          disabled={refreshing}
                          onClick={onRefresh}
                        >
                          <RefreshCw
                            aria-hidden="true"
                            className={cn(
                              "size-3.5",
                              refreshing && "animate-spin"
                            )}
                          />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>{t("page.view.refresh")}</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                  {canWrite ? (
                    <Button asChild size="sm">
                      <Link
                        to={pageEditPath(pageId)}
                        onClick={() =>
                          onEditClick?.(barRef.current?.offsetHeight ?? 0)
                        }
                      >
                        <Pencil aria-hidden="true" />
                        {t("page.view.edit")}
                      </Link>
                    </Button>
                  ) : null}
                </div>
              </section>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  )
}

export { FALLBACK_SHOW_SCROLL_TOP, SCROLL_DIRECTION_THRESHOLD }
