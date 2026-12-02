/**
 * 阅读态点「修改」跳转到编辑页时的单次内存交接。
 *
 * 目的有二：
 * 1. 让编辑页在 R2 `contentJson` 与编辑器分包就绪前原地以 ReadView 占位，避免空白闪烁；
 * 2. 标记本次是否「从阅读态点修改进入」，仅在此场景下触发一次锚点块高亮（编辑页内 F5 刷新
 *    会重置模块内存，因此不会误触发重复高亮）。
 */
export interface EditHandoff {
  pageId: number
  title: string
  contentHtml: string
  fromRead: boolean
}

let pendingHandoff: EditHandoff | null = null

export function setEditHandoff(handoff: Omit<EditHandoff, "fromRead">): void {
  pendingHandoff = { ...handoff, fromRead: true }
}

/** 消费=peek 后由卸载周期统一清空：仅当 pageId 匹配时返回，由编辑页卸载时调用 clearEditHandoff 清空，避免 StrictMode 双重渲染误丢。 */
export function peekEditHandoff(pageId: number): EditHandoff | null {
  if (!pendingHandoff || pendingHandoff.pageId !== pageId) return null
  return pendingHandoff
}

/** 清空单次交接信息，供编辑页卸载周期调用。 */
export function clearEditHandoff(): void {
  pendingHandoff = null
}
