import { expect, test, type FrameLocator, type Page } from '@playwright/test'

import {
  bootResearch,
  installResearchMocks,
  openMindMapDocument,
} from './fixtures'

/**
 * #1482 §3.5 Step 3/3.5：真实浏览器里的三档布局与节点栏状态验收。
 *
 * 断言对象是真实 `TargetShell` / `MindMapPanel` / `MindMapNodeChatHost` DOM，
 * 不做 CSS 字符串断言。宿主握手与 Gateway 响应由 `fixtures.ts` 提供。
 */

async function setViewport(page: Page, width: number, height = 900): Promise<void> {
  await page.setViewportSize({ width, height })
}

async function bootAt(page: Page, width: number, height = 900): Promise<FrameLocator> {
  await setViewport(page, width, height)
  await installResearchMocks(page)
  return bootResearch(page)
}

async function expectBoxWithinViewport(
  locator: ReturnType<FrameLocator['locator']>,
  width: number,
  label: string,
): Promise<void> {
  const box = await locator.boundingBox()
  expect(box, `${label} 应有可测量布局盒`).not.toBeNull()
  if (box === null) return
  expect(box.width, `${label} 宽度应大于 0`).toBeGreaterThan(0)
  expect(box.height, `${label} 高度应大于 0`).toBeGreaterThan(0)
  expect(box.x, `${label} 左边界不得被裁掉`).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width, `${label} 右边界不得超出 ${width}px`).toBeLessThanOrEqual(width + 0.5)
}

async function pageHorizontalOverflow(
  frame: FrameLocator,
): Promise<{ scrollWidth: number; innerWidth: number }> {
  return frame.locator('html').evaluate((element) => {
    const root = element as HTMLElement
    return {
      scrollWidth: root.scrollWidth,
      innerWidth: root.clientWidth,
    }
  })
}

test.describe('#1482 Mind Map 浏览器验收', () => {
  test('900px：内层横向滚动可操作，节点可点击、发送、关闭并打开引用', async ({ page }) => {
    const frame = await bootAt(page, 900)
    await openMindMapDocument(frame)

    // 1) 内层横向滚动：真实 canvas 的 scrollWidth > clientWidth，且可设置 scrollLeft。
    const canvas = frame.getByTestId('rdlens-mind-map-canvas')
    const dims = await canvas.evaluate((element) => {
      const node = element as HTMLElement
      return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }
    })
    expect(dims.scrollWidth, '900px 下导图树应超出中央列，产生内层横向滚动').toBeGreaterThan(
      dims.clientWidth,
    )
    const scrollLeft = await canvas.evaluate((element) => {
      const node = element as HTMLElement
      node.scrollLeft = 120
      return node.scrollLeft
    })
    expect(scrollLeft).toBeGreaterThan(0)
    await canvas.evaluate((element) => {
      ;(element as HTMLElement).scrollLeft = 0
    })

    // 2) 点击节点：900px 属 <1024 的 sheet 形态，节点栏以覆盖层出现。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible()
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeVisible()

    // 3) 发送：真实 chat stream 两步 202 + SSE，消息进入 chat-messages。
    const input = nodeChat.getByTestId('chat-input')
    await expect(input).toBeVisible()
    await expect(input).toBeEnabled()
    await input.fill('900px 浏览器验收发送')
    const send = nodeChat.getByTestId('chat-send')
    await expect(send).toBeEnabled()
    await send.click()
    await expect(nodeChat.getByTestId('chat-messages')).toContainText('E2E mock answer')

    // 4) 关闭节点栏：sheet 关闭后节点栏隐藏（surface 保留但不可见）。
    await frame.getByTestId('rdlens-mind-map-node-close').click()
    await expect(nodeChat).toBeHidden()

    // 5) 打开引用：点击节点栏里的引用，宽屏阅读器覆盖层出现且标题可见。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const citation = frame.getByTestId('rdlens-mind-map-citation').first()
    await expect(citation).toBeVisible()
    await citation.click()
    const reader = frame.getByTestId('rdlens-target-reader')
    await expect(reader).toBeVisible()
    await expect(frame.getByTestId('rdlens-target-reader-back')).toBeFocused()
  })

  test('1024px：打开右栏后左栏收起，节点栏与 composer 不被裁掉', async ({ page }) => {
    const frame = await bootAt(page, 1024)
    await openMindMapDocument(frame)

    const shell = frame.getByTestId('rdlens-target-shell')
    await expect(shell).toHaveAttribute('data-breakpoint', 'compact')

    // 打开右栏（任务面板）：compact 下左栏临时收起。
    await frame.getByTestId('rdlens-target-tasks-trigger').click()
    await expect(shell).toHaveAttribute('data-right-pane-open', 'true')
    await expect(shell).toHaveAttribute('data-left-pane-collapsed', 'true')
    await expect(frame.getByTestId('rdlens-target-sources-aside')).toBeHidden()
    await expect(frame.getByTestId('rdlens-target-right-pane')).toBeVisible()

    // 节点栏在 1024 恢复 inline 形态，与中央列并排而非覆盖。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible()
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeHidden()

    const input = nodeChat.getByTestId('chat-input')
    await expect(input).toBeVisible()
    await expect(input).toBeEnabled()
    await expectBoxWithinViewport(nodeChat, 1024, '节点栏')
    await expectBoxWithinViewport(input, 1024, 'composer 输入框')
    await expectBoxWithinViewport(nodeChat.getByTestId('chat-send'), 1024, 'composer 发送按钮')
    await expectBoxWithinViewport(frame.getByTestId('rdlens-mind-map-panel'), 1024, 'Mind Map 工作区')

    const overflow = await pageHorizontalOverflow(frame)
    expect(
      overflow.scrollWidth,
      '1024px 打开右栏后不得出现整页横向滚动',
    ).toBeLessThanOrEqual(overflow.innerWidth + 1)
  })

  test('1280px：左栏、中央列、右栏三栏并存且无整页裁切', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)

    const shell = frame.getByTestId('rdlens-target-shell')
    await expect(shell).toHaveAttribute('data-breakpoint', 'wide')
    await expect(frame.getByTestId('rdlens-target-sources-aside')).toBeVisible()
    await expect(frame.getByTestId('rdlens-target-main')).toBeVisible()

    await frame.getByTestId('rdlens-target-tasks-trigger').click()
    await expect(shell).toHaveAttribute('data-right-pane-open', 'true')
    await expect(shell).not.toHaveAttribute('data-left-pane-collapsed', 'true')
    await expect(frame.getByTestId('rdlens-target-right-pane')).toBeVisible()

    await frame.locator('[data-mind-map-node="node-a"]').click()
    await expect(frame.getByTestId('rdlens-mind-map-node-chat')).toBeVisible()
    await expectBoxWithinViewport(
      frame.getByTestId('rdlens-mind-map-node-chat'),
      1280,
      '三栏下的节点栏',
    )

    const overflow = await pageHorizontalOverflow(frame)
    expect(overflow.scrollWidth, '1280px 三栏不得产生整页横向滚动').toBeLessThanOrEqual(
      overflow.innerWidth + 1,
    )
  })

  test('display:none 切换：A 节点 scrollTop 在 A→B→A 后保留', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)

    await frame.locator('[data-mind-map-node="node-a"]').click()
    const surfaceA = frame.locator(
      '[data-testid="rdlens-mind-map-node-chat-surface"][data-surface-key$=":node-a"]',
    )
    await expect(surfaceA).toHaveAttribute('data-surface-active', 'true')
    const messagesA = surfaceA.getByTestId('chat-messages')
    await expect(messagesA).toBeVisible()

    const scrollTop = await messagesA.evaluate((element) => {
      const node = element as HTMLElement
      const target = Math.min(420, Math.max(0, node.scrollHeight - node.clientHeight))
      node.scrollTop = target
      node.dispatchEvent(new Event('scroll'))
      return node.scrollTop
    })
    expect(scrollTop, '节点栏应有足够历史消息产生可滚动高度').toBeGreaterThan(0)
    // 滚动持久化有 250ms 防抖；等待后再切走。
    await page.waitForTimeout(400)

    // 切到 B：A 的 surface 以 display:none 隐藏（不卸载）。
    await frame.locator('[data-mind-map-node="node-b"]').click()
    const surfaceB = frame.locator(
      '[data-testid="rdlens-mind-map-node-chat-surface"][data-surface-key$=":node-b"]',
    )
    await expect(surfaceB).toHaveAttribute('data-surface-active', 'true')
    await expect(surfaceA).toHaveAttribute('data-surface-active', 'false')
    expect(await surfaceA.evaluate((element) => getComputedStyle(element).display)).toBe('none')

    // 回到 A：仍是同一个 DOM 容器，scrollTop 不得被重置。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    await expect(surfaceA).toHaveAttribute('data-surface-active', 'true')
    const restored = await messagesA.evaluate((element) => (element as HTMLElement).scrollTop)
    expect(Math.abs(restored - scrollTop), 'A 节点 scrollTop 应保留').toBeLessThanOrEqual(2)
  })

  test('scrollIntoView nearest：聚焦节点栏 composer 后输入区进入可视区', async ({ page }) => {
    const frame = await bootAt(page, 1024, 360)
    await openMindMapDocument(frame)
    await frame.locator('[data-mind-map-node="node-a"]').click()

    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    const input = nodeChat.getByTestId('chat-input')
    await expect(input).toBeVisible()
    await expect(input).toBeEnabled()
    const before = await input.boundingBox()
    expect(before, '聚焦前 composer 应位于 360px 视口之外').not.toBeNull()
    expect(before!.y, '聚焦前 composer 确实被裁到视口下方').toBeGreaterThan(360)
    await frame.getByTestId('rdlens-mind-map-node-chat-ask').click()

    await expect(input).toBeFocused()
    const box = await input.boundingBox()
    expect(box).not.toBeNull()
    if (box === null) return
    expect(box.x, 'composer 左边界进入可视区').toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, 'composer 右边界进入可视区').toBeLessThanOrEqual(1024.5)
    expect(box.y, 'composer 上边界进入可视区').toBeGreaterThanOrEqual(0)
    expect(box.y + box.height, 'composer 下边界进入 360px 可视区').toBeLessThanOrEqual(360.5)
  })
})
