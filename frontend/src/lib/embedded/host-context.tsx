'use client'

import { createContext, useContext } from 'react'
import type { HostLanguage } from './messages'
import type { HostTopbarActionRequest, HostTopbarState } from './session'

/**
 * W1 宿主契约 v1：父页面经嵌入会话协议下发的宿主级上下文。
 *
 * - `language`：宿主级语言偏好（D-UI-02），工作台不设第二套语言开关；
 *   语言应用本身由 shell 通过 i18next `changeLanguage` 完成，本上下文只
 *   提供当前生效值（渲染/测试可观察）。
 * - `projectName`：宿主项目可读名（D-UI-01，token/refresh 可选字段）；
 *   `null` 表示宿主未提供（顶栏回退到通用「Research」，不伪造身份）。
 *
 * 本上下文与主题一样**只在 authenticated 会话存续期间**由 shell 提供；
 * 无 Provider（旧测试/孤立渲染）时读取返回 `null`，调用方自行回退。
 */

export interface ResearchHostValue {
  /** 宿主下发并已应用的语言；null = 未收到 language 消息（嵌入式默认 en-US） */
  language: HostLanguage | null
  /** 宿主项目可读名；null = 缺失/未认证（不伪造项目身份） */
  projectName: string | null
  /**
   * #1718 host_topbar_v1：已协商的宿主顶栏接管；null = 旧宿主/未认证/无有效
   * offer（fail-closed：不呈现宿主控制，不伪造账号/语言/退出）。
   */
  topbar: HostTopbarState | null
  /** 当前会话是否处于已认证态（未认证/旧宿主一律不呈现宿主控制） */
  authenticated: boolean
  /** 向宿主请求有限顶栏动作；无会话/未协商时实现返回 false（或为 null） */
  requestTopbarAction: ((request: HostTopbarActionRequest) => boolean) | null
  /** 顶栏 DOM 提交/可操作性与遮蔽上报；无会话时为 null */
  setTopbarAvailable: ((available: boolean) => void) | null
}

const ResearchHostContext = createContext<ResearchHostValue | null>(null)

export function ResearchHostProvider({
  language,
  projectName,
  topbar = null,
  authenticated = true,
  requestTopbarAction = null,
  setTopbarAvailable = null,
  children,
}: {
  language?: HostLanguage | null
  projectName?: string | null
  topbar?: HostTopbarState | null
  authenticated?: boolean
  requestTopbarAction?: ((request: HostTopbarActionRequest) => boolean) | null
  setTopbarAvailable?: ((available: boolean) => void) | null
  children: React.ReactNode
}): React.ReactNode {
  const value: ResearchHostValue = {
    language: language ?? null,
    projectName: projectName ?? null,
    topbar: topbar ?? null,
    authenticated,
    requestTopbarAction: requestTopbarAction ?? null,
    setTopbarAvailable: setTopbarAvailable ?? null,
  }
  return (
    <ResearchHostContext.Provider value={value}>{children}</ResearchHostContext.Provider>
  )
}

/** 读取宿主上下文；无 Provider 返回 null（fail-open 到通用文案，不抛错）。 */
export function useResearchHostOptional(): ResearchHostValue | null {
  return useContext(ResearchHostContext)
}

/** 严格读取（顶栏等必须有宿主上下文的组件）；无 Provider 抛错。 */
export function useResearchHost(): ResearchHostValue {
  const value = useContext(ResearchHostContext)
  if (value === null) {
    throw new Error('research host context is not available')
  }
  return value
}
