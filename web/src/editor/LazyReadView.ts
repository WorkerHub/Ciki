import { lazy } from "react"

/**
 * 阅读态与编辑占位态共用同一个 React.lazy 包装：
 * 阅读页已解析并挂载后，跳进编辑页时命中同一缓存实例，首帧即可同步渲染 ReadView。
 */
export const LazyReadView = lazy(() =>
  import("@/editor/ReadView").then((module) => ({
    default: module.ReadView
  }))
)
