import { Component, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { isRouteErrorResponse, useRouteError } from "react-router"
import { Button } from "@/components/ui/button"

function ErrorFallbackView({ detail }: { detail?: string }) {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center px-6 py-12 text-center">
      <div className="max-w-md space-y-3 rounded-xl border border-border bg-card p-6 shadow-xs">
        <p role="alert" className="text-base font-semibold text-foreground">
          {t("common.error", "页面加载出现异常")}
        </p>
        {detail ? (
          <p className="text-xs text-muted-foreground break-words">{detail}</p>
        ) : null}
        <div className="flex justify-center gap-2 pt-2">
          <Button
            type="button"
            size="sm"
            onClick={() => window.location.reload()}
          >
            {t("common.retry")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              window.location.assign("/")
            }}
          >
            {t("page.backHome")}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** React Router 路由级错误边界：兜底渲染异常与发版后懒加载 chunk 失败。 */
export function RouteErrorBoundary() {
  const error = useRouteError()
  let detail: string | undefined
  if (isRouteErrorResponse(error)) {
    detail = `${error.status} ${error.statusText}`
  } else if (error instanceof Error) {
    detail = error.message
  }
  return <ErrorFallbackView detail={detail} />
}

interface BoundaryState {
  error: Error | null
}

/** 顶层 React ErrorBoundary：兜底 Router 外部的任何未捕获渲染异常。 */
export class AppErrorBoundary extends Component<
  { children: ReactNode },
  BoundaryState
> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error }
  }

  render() {
    if (this.state.error) {
      return <ErrorFallbackView detail={this.state.error.message} />
    }
    return this.props.children
  }
}
