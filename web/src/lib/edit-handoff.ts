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

/** 读取但不立刻销毁交接信息（匹配 pageId 才返回），由挂载后的清理周期统一清空。 */
export function peekEditHandoff(pageId: number): EditHandoff | null {
  if (!pendingHandoff || pendingHandoff.pageId !== pageId) return null
  return pendingHandoff
}

/** 消费一次交接信息：仅当 pageId 匹配时返回并清空，避免跨页串用或重复高亮。 */
export function takeEditHandoff(pageId: number): EditHandoff | null {
  if (!pendingHandoff || pendingHandoff.pageId !== pageId) {
    pendingHandoff = null
    return null
  }
  const current = pendingHandoff
  pendingHandoff = null
  return current
}

export function clearEditHandoff(): void {
  pendingHandoff = null
}
