import type { TFunction } from "i18next"
import type { NavigateFunction } from "react-router"
import { toast } from "sonner"
import {
  ApiError,
  commentsApi,
  type NotificationDto,
  pagesApi
} from "@/lib/api"
import { pagePath } from "@/lib/routes"

/**
 * 校验通知指向的页面与评论是否仍存在，存在则跳转至对应评论锚点，
 * 否则给出轻提示而不跳入失效页面。NotificationMenu 与 NotificationsPage 共用。
 */
export async function navigateToNotificationTarget(
  item: NotificationDto,
  options: {
    navigate: NavigateFunction
    t: TFunction
    onBeforeNavigate?: () => void
  }
): Promise<boolean> {
  const { navigate, t, onBeforeNavigate } = options
  const targetUrl = `${pagePath(item.pageId)}#comment-${item.commentId}`

  try {
    const [, commentList] = await Promise.all([
      pagesApi.get(item.pageId),
      commentsApi.list(item.pageId)
    ])

    const exists = commentList.threads.some(
      (thread) =>
        (thread.id === item.commentId && !thread.deletedAt) ||
        thread.replies.some(
          (reply) => reply.id === item.commentId && !reply.deletedAt
        )
    )

    if (!exists) {
      toast(t("notifications.commentDeleted"))
      return false
    }

    onBeforeNavigate?.()
    navigate(targetUrl)
    return true
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      toast(t("notifications.pageDeleted"))
      return false
    }
    onBeforeNavigate?.()
    navigate(targetUrl)
    return true
  }
}
