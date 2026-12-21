'use client'

import { ArrowLeft, FolderOpen, History, Languages, ListChecks, LogOut, Plus } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/hooks/use-translation'
import { useResearchHostOptional } from '@/lib/embedded/host-context'
import { ResearchGlobalModelBar } from '../ResearchGlobalModelBar'
import type { TargetRightPaneKind } from './target-types'
import type { ResearchContextLevel } from '@/lib/research/types'

/**
 * UI-02 顶栏（W1 #1104；UI 规格 v1 §5.2；#1718 §3.1 统一顶栏）。
 *
 * - 约 48px 高、固定不随内容滚动，窄视口允许紧凑换行（`flex-wrap`）；
 * - 项目名是**唯一**项目身份（D-UI-01）：宿主未下发时回退通用「Research」
 *   且不伪造；单行省略 + 完整 `aria-label`（I18N-04）；
 * - 当前会话标题/对话历史/新对话迁移到统一顶栏：沿用原受限标题占位
 *   （R13：受限会话的可见文案、`title`、`aria-label` 均不泄露真实标题）与
 *   原 loading/error/会话能力/creating 门禁 + 可见原因；仅对话视图可操作；
 * - 已确认模型复用 `ResearchGlobalModelBar`（BEH-08 模型诚实，唯一模型入口）；
 * - 搜索历史入口（#1429）：只读查看已保存的搜索记录并跳转引用，不新建搜索；
 *   仅 `/models` 严格上报 `capabilities.search_history === true` 才显示；
 * - 任务入口显示未完成计数（`aria-label` 含计数，徽标本身 aria-hidden）；
 * - 成果入口打开右栏成果目录；
 * - #1718 host_topbar_v1：仅当宿主经协议协商出有效 offer 且会话已认证时
 *   才呈现返回/语言/用户名/退出等宿主控制（fail-closed：旧宿主/未认证/
 *   offer 无效/作废一律不渲染，不伪造宿主控制或账号）；子端只请求有限
 *   动作（`onRequestTopbarAction`），语言控件显示宿主下发偏好；
 * - 1600 以下隐藏非关键标签文字（`hidden min-[1600px]:inline`）以避免 1366/1440
 *   顶栏换行超出约 48px 常态高度；保留图标按钮、可访问名与 title 提示。
 */
export interface TargetTopBarProps {
  /** 宿主项目可读名；null = 宿主未提供 → 通用「Research」 */
  projectName: string | null
  /** 未完成研究任务数（来自唯一 Jobs 控制器） */
  activeJobCount: number
  /** 当前打开的右栏面板（驱动 aria-expanded，不伪造展开态） */
  rightPane: TargetRightPaneKind | null
  /** 打开右栏面板；第二参数为焦点返回用触发元素 */
  onOpenPane: (kind: TargetRightPaneKind, trigger: HTMLElement) => void
  /** `/models` 严格上报 `capabilities.search_history === true` 才显示入口 */
  searchHistoryEnabled: boolean
  /** 只读历史 Dialog 当前打开态（驱动 aria-expanded；不伪造展开态） */
  searchHistoryOpen: boolean
  onOpenSearchHistory: () => void
  /**
   * #1718 统一顶栏：当前会话标题（受限会话已由 shell 替换为受限占位）。
   * `null`/缺省 = 不渲染会话标题区（兼容旧调用）。
   */
  conversationTitle?: string | null
  /** 会话类控件（历史/新对话）是否可操作；仅对话视图为 true */
  conversationView?: boolean
  /** 对话历史门禁（迁移自 TargetConversation） */
  historyAvailable?: boolean
  historyUnavailableReason?: string | null
  onOpenHistory?: (trigger: HTMLElement) => void
  /** 新对话门禁（迁移自 TargetConversation） */
  createAvailable?: boolean
  createUnavailableReason?: string | null
  onNewConversation?: () => void
  /** #1731 R12：当前上下文档位与实际计划上下文摘要（缺省不渲染）。 */
  contextLevel?: ResearchContextLevel | null
  contextLevelSummary?: string | null
}

export function TargetTopBar({
  projectName,
  activeJobCount,
  rightPane,
  onOpenPane,
  searchHistoryEnabled,
  searchHistoryOpen,
  onOpenSearchHistory,
  conversationTitle = null,
  conversationView = true,
  historyAvailable = false,
  historyUnavailableReason = null,
  onOpenHistory,
  createAvailable = false,
  createUnavailableReason = null,
  onNewConversation,
  contextLevel = null,
  contextLevelSummary = null,
}: TargetTopBarProps) {
  const { t } = useTranslation()
  const host = useResearchHostOptional()
  const hostTopbar = host?.topbar ?? null
  const hostActionAvailable =
    hostTopbar !== null && host?.authenticated !== false && host?.requestTopbarAction != null
  const hostLanguage = host?.language ?? 'en-US'
  const nextLanguage = hostLanguage === 'zh-CN' ? 'en-US' : 'zh-CN'
  const fallback = t('research.target.topbar.projectFallback')
  const displayName = projectName !== null && projectName.trim().length > 0
    ? projectName
    : fallback
  const projectAria =
    projectName !== null && projectName.trim().length > 0
      ? t('research.target.topbar.projectLabel', { name: projectName })
      : fallback
  const createReason =
    createUnavailableReason ?? t('research.target.conversation.newUnavailable')

  return (
    <header
      className="flex min-h-[48px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-5 py-1.5 max-xl:px-[18px]"
      style={{
        borderColor: 'var(--rdlens-line)',
        backgroundColor: 'var(--rdlens-paper)',
      }}
      data-testid="rdlens-target-topbar"
    >
      <div className="flex min-w-0 items-center gap-2">
        {hostActionAvailable && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-9 w-9 shrink-0"
            data-testid="rdlens-target-topbar-back"
            aria-label={t('research.target.topbar.back')}
            title={t('research.target.topbar.back')}
            onClick={() => host?.requestTopbarAction?.({ action: 'back' })}
          >
            <ArrowLeft aria-hidden="true" className="h-4 w-4" />
          </Button>
        )}
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
          style={{ backgroundColor: 'var(--rdlens-evidence)' }}
        />
        <h1
          className="rdlens-serif min-w-0 max-w-[12rem] truncate text-sm font-semibold"
          title={displayName}
          aria-label={projectAria}
          data-testid="rdlens-target-project-name"
          data-project-source={projectName === null || projectName.trim().length === 0 ? 'fallback' : 'host'}
        >
          {displayName}
        </h1>
      </div>

      {(conversationTitle !== null ||
        (conversationView &&
          (onOpenHistory !== undefined || onNewConversation !== undefined))) && (
        <div className="flex min-w-0 items-center gap-1.5">
          {conversationTitle !== null && (
            <h2
              className="rdlens-serif min-w-0 max-w-[16rem] truncate text-sm font-medium"
              title={conversationTitle}
              aria-label={conversationTitle}
              data-testid="rdlens-target-topbar-conversation-title"
            >
              {conversationTitle}
            </h2>
          )}
          {conversationView && onOpenHistory !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 gap-1.5"
              disabled={!historyAvailable}
              title={
                historyAvailable
                  ? t('research.target.topbar.conversationHistory')
                  : historyUnavailableReason ?? undefined
              }
              aria-label={t('research.target.topbar.conversationHistory')}
              aria-describedby={
                historyAvailable ? undefined : 'rdlens-target-topbar-history-reason'
              }
              aria-expanded={rightPane === 'conversations'}
              // A11Y-03：仅在面板真实渲染时输出 aria-controls（关闭时不悬空）
              aria-controls={rightPane !== null ? 'rdlens-target-right-pane' : undefined}
              onClick={(event) => onOpenHistory(event.currentTarget)}
              data-testid="rdlens-target-topbar-history-trigger"
            >
              <History aria-hidden="true" className="h-4 w-4" />
              <span className="hidden min-[1600px]:inline">
                {t('research.target.topbar.conversationHistory')}
              </span>
            </Button>
          )}
          {conversationView && onNewConversation !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 gap-1.5"
              disabled={!createAvailable}
              title={createAvailable ? t('research.target.topbar.newConversation') : createReason}
              aria-label={t('research.target.topbar.newConversation')}
              aria-describedby={createAvailable ? undefined : 'rdlens-target-topbar-new-reason'}
              onClick={onNewConversation}
              data-testid="rdlens-target-topbar-new-conversation"
            >
              <Plus aria-hidden="true" className="h-4 w-4" />
              <span className="hidden min-[1600px]:inline">{t('research.target.topbar.newConversation')}</span>
            </Button>
          )}
        </div>
      )}

      {conversationView && !historyAvailable && onOpenHistory !== undefined && (
        <p
          id="rdlens-target-topbar-history-reason"
          className="text-xs"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-target-topbar-history-reason"
        >
          {historyUnavailableReason}
        </p>
      )}
      {conversationView && !createAvailable && onNewConversation !== undefined && (
        <p
          id="rdlens-target-topbar-new-reason"
          className="text-xs"
          style={{ color: 'var(--rdlens-ink-muted)' }}
          data-testid="rdlens-target-topbar-new-reason"
        >
          {createReason}
        </p>
      )}

      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
        {contextLevel !== null && (
          <span
            className="inline-flex min-w-0 items-center gap-1 rounded-[3px] px-1.5 py-0.5 text-xs"
            style={{ backgroundColor: 'var(--rdlens-cite-field)', color: 'var(--rdlens-ink)' }}
            title={contextLevelSummary ?? undefined}
            aria-label={contextLevelSummary ?? undefined}
            data-testid="rdlens-target-topbar-context-level"
            data-context-level={contextLevel}
          >
            <span className="min-w-0 truncate">{contextLevelSummary}</span>
          </span>
        )}
        {/* 已确认模型（唯一模型入口；外部/本地/不可用状态由该控件自身呈现） */}
        <ResearchGlobalModelBar />

        {searchHistoryEnabled && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9"
            data-testid="rdlens-target-search-history"
            aria-label={t('research.searchHistory.title')}
            title={t('research.searchHistory.title')}
            aria-haspopup="dialog"
            aria-expanded={searchHistoryOpen}
            onClick={onOpenSearchHistory}
          >
            <History aria-hidden="true" className="h-4 w-4" />
          </Button>
        )}

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9 gap-1.5"
          data-testid="rdlens-target-tasks-trigger"
          title={t('research.target.topbar.tasks')}
          aria-label={
            activeJobCount > 0
              ? t('research.target.topbar.tasksActive', { count: activeJobCount })
              : t('research.target.topbar.tasks')
          }
          aria-expanded={rightPane === 'tasks'}
          // A11Y-03：仅在面板真实渲染时输出 aria-controls（关闭时不悬空）
          aria-controls={rightPane !== null ? 'rdlens-target-right-pane' : undefined}
          onClick={(event) => onOpenPane('tasks', event.currentTarget)}
        >
          <ListChecks aria-hidden="true" className="h-4 w-4" />
          <span className="hidden min-[1600px]:inline">{t('research.target.topbar.tasks')}</span>
          {activeJobCount > 0 && (
            <span
              aria-hidden="true"
              className="inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[11px] font-semibold"
              style={{
                backgroundColor: 'var(--rdlens-evidence)',
                color: 'var(--rdlens-on-evidence)',
              }}
              data-testid="rdlens-target-tasks-badge"
            >
              {activeJobCount}
            </span>
          )}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9 gap-1.5"
          data-testid="rdlens-target-outcomes-trigger"
          title={t('research.target.topbar.outcomes')}
          aria-label={t('research.target.topbar.outcomes')}
          aria-expanded={rightPane === 'outcomes'}
          aria-controls={rightPane !== null ? 'rdlens-target-right-pane' : undefined}
          onClick={(event) => onOpenPane('outcomes', event.currentTarget)}
        >
          <FolderOpen aria-hidden="true" className="h-4 w-4" />
          <span className="hidden min-[1600px]:inline">{t('research.target.topbar.outcomes')}</span>
        </Button>

        {hostActionAvailable && (
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9 gap-1.5"
              data-testid="rdlens-target-topbar-language"
              aria-label={t('research.target.topbar.language')}
              title={t('research.target.topbar.language')}
              onClick={() =>
                host?.requestTopbarAction?.({ action: 'set_language', language: nextLanguage })
              }
            >
              <Languages aria-hidden="true" className="h-4 w-4" />
              <span className="hidden min-[1600px]:inline">
                {hostLanguage === 'zh-CN'
                  ? t('research.target.topbar.languageZh')
                  : t('research.target.topbar.languageEn')}
              </span>
            </Button>
            {/* #1718 §3.1：用户名受控省略；非交互文本也保持键盘可聚焦，使
                完整原值（title/aria-label）可被键盘与读屏用户访问；焦点环由
                `.rdlens-target-shell :focus-visible` 统一提供。 */}
            <span
              className="min-w-0 max-w-[10rem] truncate text-sm font-medium"
              title={hostTopbar.username}
              aria-label={hostTopbar.username}
              tabIndex={0}
              data-testid="rdlens-target-topbar-username"
            >
              {hostTopbar.username}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 gap-1.5"
              data-testid="rdlens-target-topbar-logout"
              aria-label={t('research.target.topbar.logout')}
              title={t('research.target.topbar.logout')}
              onClick={() => host?.requestTopbarAction?.({ action: 'logout' })}
            >
              <LogOut aria-hidden="true" className="h-4 w-4" />
              <span className="hidden min-[1600px]:inline">{t('research.target.topbar.logout')}</span>
            </Button>
          </div>
        )}
      </div>
    </header>
  )
}
