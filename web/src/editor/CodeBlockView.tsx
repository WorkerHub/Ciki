import {
  NodeViewContent,
  type NodeViewProps,
  NodeViewWrapper
} from "@tiptap/react"
import { Check, ChevronDown, ChevronRight, Code2, Copy } from "lucide-react"
import { useEffect, useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { COMMON_LANGUAGES, languageLabel } from "@/editor/languages"
import { loadLanguage, lowlight } from "@/editor/lowlight"
import { resolveInitialCollapsed } from "@/lib/code-block-collapse"

const NO_LANGUAGE = "none"

/**
 * 折叠栏与展开头部共用同一套布局、垂直内边距（py-1）与垂直居中（items-center），
 * 「展开代码/收起代码」入口也共用同一套外观（11px、浅色、悬停变深，不带 py-1，
 * 以免叠在外层 py-1 上把栏撑高），位置都固定在代码块顶栏右侧：
 * 折叠栏的语言名留在左侧，「展开代码」入口在右端，
 * 展开态的「收起代码」也在右端（编辑态控件、语言 Select 与复制按钮位置不变）。
 * 展开态的复制按钮压到 size-[18px]（不高于 11px 文字行高），避免把约 27px 的紧凑栏撑高。
 * 收起态在复制按钮同位放一个同宽同高且不可见、不可交互的占位，保证两态开关横向坐标一致。
 */
const CODE_HEADER_BAR =
  "flex items-center justify-between gap-2 bg-[#eef1f4] px-2.5 py-1"
const CODE_HEADER_EXPANDED_BORDER =
  "border-b border-[color-mix(in_oklch,var(--border)_65%,transparent)]"
const CODE_HEADER_LABEL =
  "flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[#57606a]"
const CODE_HEADER_ACTIONS = "flex shrink-0 items-center gap-1"
const COLLAPSE_ENTRY =
  "flex items-center gap-1 rounded px-1.5 text-[11px] font-medium text-[#57606a] hover:bg-black/5"
const COPY_BUTTON_SIZE = "size-[18px]"

/**
 * 代码块 NodeView：语言角标 + 复制按钮在「编辑态与阅读态都显示」（规格 §4）。
 * 高亮由 CodeBlockLowlight 的 decoration 完成，正文里始终是纯文本，
 * 所以复制出来的永远是代码本身，不会带上 span。
 *
 * 折叠只在阅读态生效（规格 §三：编辑态永不折叠，作者要能改全文）：
 * - 初始折叠的块渲染成一条折叠栏；展开后「收起代码」入口落在同一条栏的右侧，
 *   展开/收起来回切换时开关不左右跳位；
 * - <pre> 始终留在 DOM 里（NodeViewContent 的 contentDOM 不能摘），靠 hidden 属性藏起来。
 */
export function CodeBlockView({
  node,
  editor,
  updateAttributes
}: NodeViewProps) {
  const language = (node.attrs.language as string | null) || ""
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  // 只有「初始折叠」的块给展开/收起入口；初始展开的块不加控件（UI 极简）
  const collapsible =
    !editor.isEditable &&
    resolveInitialCollapsed(node.attrs.collapsed, node.textContent)
  const [opened, setOpened] = useState(false)
  const collapsed = collapsible && !opened
  const panelId = useId()
  const toggleLabelId = useId()

  useEffect(() => {
    const normalized = language.toLowerCase().trim()
    if (!normalized || lowlight.registered(normalized)) return
    let cancelled = false
    void loadLanguage(normalized).then((success) => {
      if (success && !cancelled && editor && !editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta("lowlight", true))
      }
    })
    return () => {
      cancelled = true
    }
  }, [language, editor])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(node.textContent)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      setCopied(false)
    }
  }

  return (
    <NodeViewWrapper className="code-block" data-code-block="">
      {collapsed ? (
        <div
          className={CODE_HEADER_BAR}
          contentEditable={false}
          data-code-header=""
        >
          <div className={CODE_HEADER_LABEL}>
            {language ? (
              <span className="truncate" data-code-language="">
                {languageLabel(language)}
              </span>
            ) : null}
          </div>
          <div className={CODE_HEADER_ACTIONS}>
            <button
              type="button"
              onClick={() => setOpened(true)}
              aria-expanded={false}
              aria-controls={panelId}
              className={COLLAPSE_ENTRY}
            >
              <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
              {t("editor.codeBlock.show")}
            </button>
            <span
              aria-hidden="true"
              className={`pointer-events-none shrink-0 ${COPY_BUTTON_SIZE} max-md:size-8`}
            />
          </div>
        </div>
      ) : (
        <div
          className={`${CODE_HEADER_BAR} ${CODE_HEADER_EXPANDED_BORDER}`}
          contentEditable={false}
          data-code-header=""
        >
          <div className={CODE_HEADER_LABEL}>
            <Code2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate" data-code-language="">
              {languageLabel(language) ?? t("editor.languages.plaintext")}
            </span>
          </div>
          <div className={CODE_HEADER_ACTIONS}>
            {collapsible ? (
              <button
                type="button"
                onClick={() => setOpened(false)}
                aria-expanded={true}
                aria-controls={panelId}
                className={COLLAPSE_ENTRY}
              >
                <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                {t("editor.codeBlock.hide")}
              </button>
            ) : null}
            {editor.isEditable ? (
              <>
                <span id={toggleLabelId} className="text-[11px] text-[#57606a]">
                  {t("editor.codeBlock.collapseByDefault")}
                </span>
                <Switch
                  size="sm"
                  aria-labelledby={toggleLabelId}
                  checked={node.attrs.collapsed === true}
                  onCheckedChange={(checked) =>
                    updateAttributes({ collapsed: checked })
                  }
                />
                <Select
                  value={language || NO_LANGUAGE}
                  onValueChange={(value) =>
                    updateAttributes({
                      language: value === NO_LANGUAGE ? null : value
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={t("editor.codeBlock.language")}
                    className="h-6 w-[7.5rem] border-transparent bg-transparent px-1.5 text-[11px] text-[#57606a] hover:bg-black/5"
                  >
                    <SelectValue
                      placeholder={t("editor.codeBlock.languagePlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    <SelectItem value={NO_LANGUAGE}>
                      {t("editor.languages.plaintext")}
                    </SelectItem>
                    {COMMON_LANGUAGES.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            ) : null}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={copy}
              aria-label={
                copied
                  ? t("editor.codeBlock.copied")
                  : t("editor.codeBlock.copy")
              }
              title={
                copied
                  ? t("editor.codeBlock.copied")
                  : t("editor.codeBlock.copy")
              }
              className={`${COPY_BUTTON_SIZE} text-[#57606a] hover:bg-black/5`}
            >
              {copied ? (
                <Check aria-hidden="true" />
              ) : (
                <Copy aria-hidden="true" />
              )}
            </Button>
          </div>
        </div>
      )}
      <pre id={panelId} hidden={collapsed}>
        {/*
          v3 的 NodeViewContent 用 NoInfer<T> 拦掉了对 as 的推断，必须显式给泛型参数。
          保留 <code> 元素：index.css 的 .code-block > pre > code 样式依赖它。
        */}
        <NodeViewContent<"code">
          as="code"
          className={language ? `language-${language}` : undefined}
          /*
            NodeViewContent 默认给内容元素挂行内 `white-space: pre-wrap`，代码会按空格折行。
            它把 props.style 合并在自己的默认值之后，所以这里传 pre 就能就地覆盖——
            不用 !important 去压行内样式（index.css 的 word-break 复位仍保留）。
          */
          style={{ whiteSpace: "pre" }}
        />
      </pre>
    </NodeViewWrapper>
  )
}
