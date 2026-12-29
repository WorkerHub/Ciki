import { Check, Copy, Plug } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  ApiError,
  describeApiError,
  type McpGrantSummary,
  meApi
} from "@/lib/api"
import { formatDateTime } from "@/lib/format"

/**
 * 设置页「MCP 授权」卡（MCP 规格 §4.4）：
 * - 展示当前站点可复制的 MCP 接入地址 `<origin>/mcp` 与客户端引导说明；
 * - 展示本人名下所有未吊销 OAuth/MCP 客户端授权（含已停用 Agent 的授权并标「已停用」），
 *   支持逐条吊销（立即失效整条授权家族）。
 */
export function McpGrantsCard() {
  const { t } = useTranslation()
  const [grants, setGrants] = useState<McpGrantSummary[] | null>(null)
  const [loadingError, setLoadingError] = useState("")
  const [error, setError] = useState("")
  const [noticeKey, setNoticeKey] = useState("")
  const [busy, setBusy] = useState(false)
  const [revoking, setRevoking] = useState<McpGrantSummary | null>(null)
  const [copiedEndpoint, setCopiedEndpoint] = useState(false)

  const mcpEndpoint =
    typeof window !== "undefined" ? `${window.location.origin}/mcp` : "/mcp"

  const load = useCallback(async () => {
    setLoadingError("")
    try {
      setGrants((await meApi.mcpGrants()).grants)
    } catch (loadError) {
      setGrants(null)
      setLoadingError(describeApiError(loadError))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const copyEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(mcpEndpoint)
      setCopiedEndpoint(true)
      window.setTimeout(() => setCopiedEndpoint(false), 2000)
    } catch {
      setError(t("settings.tokens.common.copyFailed"))
    }
  }

  const revoke = async (grant: McpGrantSummary) => {
    setError("")
    setNoticeKey("")
    setRevoking(null)
    setBusy(true)
    try {
      await meApi.revokeMcpGrant(grant.id)
      setNoticeKey("settings.tokens.mcp.revoked")
      await load()
    } catch (revokeFailure) {
      if (revokeFailure instanceof ApiError && revokeFailure.status === 404) {
        setNoticeKey("settings.tokens.mcp.missing")
        await load()
      } else {
        setError(describeApiError(revokeFailure))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2 text-base">
            <Plug className="size-4 text-muted-foreground" aria-hidden="true" />
            {t("settings.tokens.mcp.title")}
          </CardTitle>
          <p className="text-xs text-muted-foreground">
            {t("settings.tokens.mcp.description")}
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t("settings.tokens.mcp.endpointLabel")}
            </p>
            <code className="block truncate font-mono text-xs text-foreground">
              {mcpEndpoint}
            </code>
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void copyEndpoint()}
            aria-label={t("settings.tokens.mcp.copyEndpoint")}
          >
            {copiedEndpoint ? (
              <>
                <Check className="size-3.5" aria-hidden="true" />
                {t("settings.tokens.mcp.copiedEndpoint")}
              </>
            ) : (
              <>
                <Copy className="size-3.5" aria-hidden="true" />
                {t("settings.tokens.common.copy")}
              </>
            )}
          </Button>
        </div>

        {noticeKey ? (
          <p
            role="status"
            className="rounded-md bg-muted px-3 py-2 text-xs text-foreground"
          >
            {t(noticeKey)}
          </p>
        ) : null}
        {error ? (
          <p
            role="alert"
            className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </p>
        ) : null}

        {loadingError ? (
          <div className="flex items-center justify-between gap-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>{loadingError}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void load()}
            >
              {t("common.retry")}
            </Button>
          </div>
        ) : grants === null ? (
          <p className="text-xs text-muted-foreground">
            {t("settings.tokens.common.loading")}
          </p>
        ) : grants.length === 0 ? (
          <div className="space-y-1 rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">
              {t("settings.tokens.mcp.empty")}
            </p>
            <p>
              {t("settings.tokens.mcp.emptyGuide", { endpoint: mcpEndpoint })}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {grants.map((grant) => (
              <li
                key={grant.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium">
                      {grant.clientName}
                    </span>
                    <Badge variant="secondary" className="text-[10px]">
                      {grant.accessLevel === "write"
                        ? t("settings.tokens.mcp.levelWrite")
                        : t("settings.tokens.mcp.levelRead")}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      {grant.identityKind === "agent"
                        ? t("settings.tokens.mcp.identityAgent", {
                            name: grant.identityUsername
                          })
                        : t("settings.tokens.mcp.identitySelf", {
                            name: grant.identityUsername
                          })}
                    </Badge>
                    {grant.identityActive === false ? (
                      <Badge variant="destructive" className="text-[10px]">
                        {t("settings.tokens.mcp.inactiveBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("settings.tokens.mcp.grantedAt", {
                      time: formatDateTime(grant.createdAt)
                    })}
                    {" · "}
                    {grant.lastUsedAt
                      ? t("settings.tokens.common.lastUsed", {
                          time: formatDateTime(grant.lastUsedAt)
                        })
                      : t("settings.tokens.common.neverUsed")}
                  </p>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setRevoking(grant)}
                >
                  {t("settings.tokens.mcp.revoke")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>

      <AlertDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.tokens.mcp.revokeTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {revoking
                ? t("settings.tokens.mcp.revokeDescription", {
                    client: revoking.clientName,
                    identity: revoking.identityUsername
                  })
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (revoking) void revoke(revoking)
              }}
            >
              {t("settings.tokens.mcp.revokeConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
