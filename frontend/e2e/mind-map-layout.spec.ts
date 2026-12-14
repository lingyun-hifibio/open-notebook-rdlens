import { expect, test, type FrameLocator, type Page } from '@playwright/test'

import { bootResearch, installResearchMocks, openMindMapDocument } from './fixtures'

/**
 * #1482 §3.5 Step 3/3.5：真实浏览器里的三档布局与导图画布几何验收。
 *
 * 断言对象是真实 `TargetShell` / `MindMapPanel` / `MindMapTree` DOM，不做
 * CSS 字符串断言；宿主握手与 Gateway 响应由 `fixtures.ts` 提供。
 *
 * 坐标单位：
 * - 导图布局（节点 left/top、SVG path、viewport width/height）使用未缩放的
 *   “布局单位”；`viewport` 上的 `transform: translate(...) scale(...)` 才把它
 *   映射到屏幕像素。因此几何比较要么全部在布局单位（预览器内部），要么全部
 *   用 `boundingBox()` 的屏幕像素并显式乘/除 `scale`。
 * - 本 spec 的容差：屏幕像素断言 2px（抗锯齿 + 边框），布局单位断言 1px，
 *   `scale` 断言 1e-3。
 */

const LONG_TITLE =
  '证据链与跨来源一致性检查：这个节点标题故意很长，用于在 900px 视口内制造横向溢出并固定真实 DOM 结构'

/** 与 `mind-map-layout.ts` 的常量保持一致；用于反推期望几何。 */
const NODE_WIDTH = 240
const NODE_HEIGHT = 72
const COLUMN_GAP = 64
const ROW_GAP = 16
const CHILD_X = NODE_WIDTH + COLUMN_GAP // 304
const ROW_PITCH = NODE_HEIGHT + ROW_GAP // 88

const JOB_ID = 'job-e2e-1'

type ViewTransform = { x: number; y: number; scale: number; raw: string }

async function setViewport(page: Page, width: number, height = 900): Promise<void> {
  await page.setViewportSize({ width, height })
}

async function bootAt(page: Page, width: number, height = 900): Promise<FrameLocator> {
  await setViewport(page, width, height)
  await installResearchMocks(page)
  return bootResearch(page)
}

function canvas(frame: FrameLocator): ReturnType<FrameLocator['getByTestId']> {
  return frame.getByTestId('rdlens-mind-map-canvas')
}

function viewport(frame: FrameLocator): ReturnType<FrameLocator['getByTestId']> {
  return frame.getByTestId('rdlens-mind-map-viewport')
}

/** 解析 viewport 的内联 transform（唯一真源：`translate(Xpx, Ypx) scale(S)`）。 */
async function readView(frame: FrameLocator): Promise<ViewTransform> {
  const raw = await viewport(frame).evaluate((element) => (element as HTMLElement).style.transform)
  const match = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\((-?[\d.]+)\)/.exec(raw)
  expect(match, `viewport transform 应为 translate/scale，实际为 ${raw}`).not.toBeNull()
  const [, x, y, scale] = match!
  return { x: Number(x), y: Number(y), scale: Number(scale), raw }
}

/** 按 `fitMindMapView` 的公式在浏览器里算期望 fit（布局单位 → 像素）。 */
async function expectedFit(frame: FrameLocator): Promise<{ x: number; y: number; scale: number }> {
  return canvas(frame).evaluate((element) => {
    const container = element as HTMLElement
    const view = container.querySelector(
      '[data-testid="rdlens-mind-map-viewport"]',
    ) as HTMLElement
    // 画布带 p-4：实现以 content box 作为 fit 的尺寸与原点，这里先扣掉内边距。
    const style = getComputedStyle(container)
    const boxWidth =
      container.clientWidth -
      (Number.parseFloat(style.paddingLeft) || 0) -
      (Number.parseFloat(style.paddingRight) || 0)
    const boxHeight =
      container.clientHeight -
      (Number.parseFloat(style.paddingTop) || 0) -
      (Number.parseFloat(style.paddingBottom) || 0)
    const scale = Math.max(
      0.35,
      Math.min(
        1,
        Math.min(
          (boxWidth - 64) / view.offsetWidth,
          (boxHeight - 64) / view.offsetHeight,
        ),
      ),
    )
    return {
      scale,
      // 缩到 minScale 仍超出画布时偏移钉在 0（与实现一致），否则居中。
      x: Math.max(0, (boxWidth - view.offsetWidth * scale) / 2),
      y: Math.max(0, (boxHeight - view.offsetHeight * scale) / 2),
    }
  })
}

/** 等待首次自动 fit 落到 viewport 上（fit 在 layout effect 里，读完 DOM 即生效）。 */
async function waitForInitialFit(frame: FrameLocator): Promise<{ x: number; y: number; scale: number }> {
  const target = await expectedFit(frame)
  await expect
    .poll(
      async () => {
        const actual = await readView(frame)
        return (
          Math.abs(actual.x - target.x) <= 0.5 &&
          Math.abs(actual.y - target.y) <= 0.5 &&
          Math.abs(actual.scale - target.scale) <= 1e-3
        )
      },
      {
        message: `初始视图应 fit 到 canvas：期望 translate(${target.x}px, ${target.y}px) scale(${target.scale})`,
      },
    )
    .toBe(true)
  return target
}

async function expectViewCloseTo(
  frame: FrameLocator,
  target: { x: number; y: number; scale: number },
  labels = { x: 1, y: 1, scale: 1e-3 },
): Promise<ViewTransform> {
  const actual = await readView(frame)
  expect(Math.abs(actual.x - target.x), `translateX：期望 ${target.x}，实际 ${actual.x}`).toBeLessThanOrEqual(
    labels.x,
  )
  expect(Math.abs(actual.y - target.y), `translateY：期望 ${target.y}，实际 ${actual.y}`).toBeLessThanOrEqual(
    labels.y,
  )
  expect(
    Math.abs(actual.scale - target.scale),
    `scale：期望 ${target.scale}，实际 ${actual.scale}`,
  ).toBeLessThanOrEqual(labels.scale)
  return actual
}

type CanvasMetrics = {
  layout: string | null
  left: number
  top: number
  right: number
  bottom: number
  clientWidth: number
  clientHeight: number
  scrollWidth: number
  scrollHeight: number
}

/** canvas 的客户区（像素）：节点可见框必须落在这里。 */
async function canvasMetrics(frame: FrameLocator): Promise<CanvasMetrics> {
  return canvas(frame).evaluate((element) => {
    const node = element as HTMLElement
    const rect = node.getBoundingClientRect()
    const left = rect.left + node.clientLeft
    const top = rect.top + node.clientTop
    return {
      layout: node.getAttribute('data-mind-map-layout'),
      left,
      top,
      right: left + node.clientWidth,
      bottom: top + node.clientHeight,
      clientWidth: node.clientWidth,
      clientHeight: node.clientHeight,
      scrollWidth: node.scrollWidth,
      scrollHeight: node.scrollHeight,
    }
  })
}

function expectBoxWithin(
  box: { x: number; y: number; width: number; height: number },
  metrics: CanvasMetrics,
  label: string,
  tolerance = 2,
): void {
  expect(box.width, `${label} 宽度应大于 0`).toBeGreaterThan(0)
  expect(box.height, `${label} 高度应大于 0`).toBeGreaterThan(0)
  expect(box.x, `${label} 左边界应落在 canvas 客户区内`).toBeGreaterThanOrEqual(
    metrics.left - tolerance,
  )
  expect(box.y, `${label} 上边界应落在 canvas 客户区内`).toBeGreaterThanOrEqual(
    metrics.top - tolerance,
  )
  expect(box.x + box.width, `${label} 右边界应落在 canvas 客户区内`).toBeLessThanOrEqual(
    metrics.right + tolerance,
  )
  expect(box.y + box.height, `${label} 下边界应落在 canvas 客户区内`).toBeLessThanOrEqual(
    metrics.bottom + tolerance,
  )
}

async function visibleNodeIds(frame: FrameLocator): Promise<string[]> {
  const ids = await frame.locator('[data-mind-map-node]').evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-mind-map-node') ?? ''),
  )
  return ids.sort()
}

async function edgePairs(frame: FrameLocator): Promise<string[]> {
  const pairs = await frame.getByTestId('rdlens-mind-map-edge').evaluateAll((elements) =>
    elements.map(
      (element) =>
        `${element.getAttribute('data-edge-from')}->${element.getAttribute('data-edge-to')}`,
    ),
  )
  return pairs.sort()
}

async function rootEdgePaths(frame: FrameLocator): Promise<Record<string, string>> {
  const rows = await frame.getByTestId('rdlens-mind-map-edge').evaluateAll((elements) =>
    elements
      .filter((element) => element.getAttribute('data-edge-from') === 'node-root')
      .map((element) => ({
        to: element.getAttribute('data-edge-to') ?? '',
        d: element.getAttribute('d') ?? '',
      })),
  )
  return Object.fromEntries(rows.map((row) => [row.to, row.d]))
}

/** 节点开关按钮：canvas（父节点 li）与 outline（父节点 div）结构一致。 */
function nodeToggle(frame: FrameLocator, nodeId: string): ReturnType<FrameLocator['locator']> {
  return frame
    .locator(`[data-mind-map-node="${nodeId}"]`)
    .locator('xpath=..')
    .getByTestId('rdlens-mind-map-toggle')
}

async function nodeLayerBox(
  frame: FrameLocator,
  nodeId: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await frame.locator(`[data-mind-map-node-layer="${nodeId}"]`).boundingBox()
  expect(box, `${nodeId} 应有可测量布局盒`).not.toBeNull()
  return box!
}

/**
 * 在 canvas 空白处拖拽。落点选在左下方内边距：视口高度只占 canvas 的一小部分，
 * 该点既不在节点/折叠按钮上，也避开 900px 下出现的底部横向滚动条。
 */
async function dragCanvas(page: Page, frame: FrameLocator, dx: number, dy: number): Promise<void> {
  const box = await canvas(frame).boundingBox()
  expect(box, 'canvas 应有可测量布局盒').not.toBeNull()
  const startX = box!.x + 8
  const startY = box!.y + box!.height - 40
  await page.mouse.move(startX, startY)
  await page.mouse.down()
  await page.mouse.move(startX + dx, startY + dy, { steps: 5 })
  await page.mouse.up()
}

async function pageHorizontalOverflow(
  frame: FrameLocator,
): Promise<{ scrollWidth: number; innerWidth: number }> {
  return frame.locator('html').evaluate((element) => {
    const root = element as HTMLElement
    return { scrollWidth: root.scrollWidth, innerWidth: root.clientWidth }
  })
}

test.describe('#1482 Mind Map 浏览器验收', () => {
  test('1280px：canvas 模式，初始只展开根节点，节点集合与连线集合正确', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    await waitForInitialFit(frame)

    const metrics = await canvasMetrics(frame)
    expect(metrics.layout, '1280px 应使用 canvas 画布（而非 outline 列表）').toBe('canvas')

    // 初始折叠规则：所有“有子节点且非根”的节点折叠 => 可见 root/a/b/b1。
    expect(await visibleNodeIds(frame)).toEqual(['node-a', 'node-b', 'node-b1', 'node-root'])
    await expect(frame.locator('[data-mind-map-node-layer="node-root"]')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    await expect(frame.locator('[data-mind-map-node-layer="node-a"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    )

    expect(await edgePairs(frame)).toEqual([
      'node-root->node-a',
      'node-root->node-b',
      'node-root->node-b1',
    ])

    // 每个可见节点的视觉框都在 canvas 客户区内（fit 之后不应被裁切）。
    const view = await readView(frame)
    for (const nodeId of ['node-root', 'node-a', 'node-b', 'node-b1']) {
      const box = await nodeLayerBox(frame, nodeId)
      expectBoxWithin(box, metrics, `${nodeId} 节点`)
      expect(box.width, `${nodeId} 宽度应为 240×scale`).toBeCloseTo(NODE_WIDTH * view.scale, 0)
      expect(box.height, `${nodeId} 高度应为 72×scale`).toBeCloseTo(NODE_HEIGHT * view.scale, 0)
    }

    // 子层 x 偏移 = (240 + 64) × scale；同层同列节点保持 88px 行距。
    const rootBox = await nodeLayerBox(frame, 'node-root')
    const aBox = await nodeLayerBox(frame, 'node-a')
    expect(aBox.x - rootBox.x, '子层 x 偏移应为 304×scale').toBeCloseTo(
      CHILD_X * view.scale,
      0,
    )
    const bBox = await nodeLayerBox(frame, 'node-b')
    expect(bBox.y - rootBox.y, 'root 与 b 同属第 2 行，基线应一致').toBeCloseTo(0, 0)
    const b1Box = await nodeLayerBox(frame, 'node-b1')
    expect(b1Box.y - bBox.y, '同列相邻叶节点行距应为 88×scale').toBeCloseTo(
      ROW_PITCH * view.scale,
      0,
    )
  })

  test('1280px：每条连线的 SVG 端点都与父/子节点布局中点对齐', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    await waitForInitialFit(frame)

    // path 在未缩放的布局坐标系里绘制：与 li 的 offsetLeft/offsetTop（布局单位）
    // 比较，二者都不受外面 scale 影响，因此容差用 1 布局单位。
    const edges = await canvas(frame).evaluate((element) => {
      const container = element as HTMLElement
      return Array.from(
        container.querySelectorAll('[data-testid="rdlens-mind-map-edge"]'),
      ).map((edge) => {
        const path = edge as SVGPathElement
        const start = path.getPointAtLength(0)
        const end = path.getPointAtLength(path.getTotalLength())
        const fromId = edge.getAttribute('data-edge-from') ?? ''
        const toId = edge.getAttribute('data-edge-to') ?? ''
        const from = container.querySelector(
          `[data-mind-map-node-layer="${fromId}"]`,
        ) as HTMLElement
        const to = container.querySelector(
          `[data-mind-map-node-layer="${toId}"]`,
        ) as HTMLElement
        return {
          fromId,
          toId,
          start: { x: start.x, y: start.y },
          end: { x: end.x, y: end.y },
          expectedStart: {
            x: Number.parseFloat(from.style.left) + from.offsetWidth,
            y: Number.parseFloat(from.style.top) + from.offsetHeight / 2,
          },
          expectedEnd: {
            x: Number.parseFloat(to.style.left),
            y: Number.parseFloat(to.style.top) + to.offsetHeight / 2,
          },
        }
      })
    })

    expect(edges.map((edge) => `${edge.fromId}->${edge.toId}`).sort()).toEqual([
      'node-root->node-a',
      'node-root->node-b',
      'node-root->node-b1',
    ])

    for (const edge of edges) {
      const label = `${edge.fromId}->${edge.toId}`
      expect(
        Math.abs(edge.start.x - edge.expectedStart.x),
        `${label} 起点 x 应等于父节点右中点`,
      ).toBeLessThanOrEqual(1)
      expect(
        Math.abs(edge.start.y - edge.expectedStart.y),
        `${label} 起点 y 应等于父节点垂直中点`,
      ).toBeLessThanOrEqual(1)
      expect(
        Math.abs(edge.end.x - edge.expectedEnd.x),
        `${label} 终点 x 应等于子节点左中点`,
      ).toBeLessThanOrEqual(1)
      expect(
        Math.abs(edge.end.y - edge.expectedEnd.y),
        `${label} 终点 y 应等于子节点垂直中点`,
      ).toBeLessThanOrEqual(1)
    }
  })

  test('1280px：折叠/展开 node-a 同步隐藏/恢复 a1 与 a→a1 连线，根连线不变', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    await waitForInitialFit(frame)

    const rootEdgesBefore = await rootEdgePaths(frame)
    expect(Object.keys(rootEdgesBefore).sort()).toEqual(['node-a', 'node-b', 'node-b1'])

    const toggle = nodeToggle(frame, 'node-a')
    // 初始 a 处于折叠态：开关可访问名是“展开”。
    await expect(toggle).toHaveAccessibleName(/Expand|展开/)
    await toggle.click()
    await expect(frame.locator('[data-mind-map-node="node-a1"]')).toBeVisible()
    await expect(frame.locator('[data-mind-map-node-layer="node-a"]')).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(await edgePairs(frame)).toEqual([
      'node-a->node-a1',
      'node-root->node-a',
      'node-root->node-b',
      'node-root->node-b1',
    ])
    // 展开只新增 a→a1；3 条根连线路径不得变化。
    expect(await rootEdgePaths(frame)).toEqual(rootEdgesBefore)

    await expect(toggle).toHaveAccessibleName(/Collapse|收起/)
    await toggle.click()
    await expect(frame.locator('[data-mind-map-node="node-a1"]')).toHaveCount(0)
    await expect(frame.locator('[data-mind-map-node-layer="node-a"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(await edgePairs(frame)).toEqual([
      'node-root->node-a',
      'node-root->node-b',
      'node-root->node-b1',
    ])
    expect(await rootEdgePaths(frame)).toEqual(rootEdgesBefore)
  })

  test('1280px：空白拖拽平移、按钮缩放与重置恢复到初始 fit', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    const fit = await waitForInitialFit(frame)
    const before = await readView(frame)

    // fitMaxScale=1：1280px 三栏下画布宽度足以按 1:1 展示。
    expect(before.scale).toBeCloseTo(1, 3)

    await dragCanvas(page, frame, 80, 40)
    const afterDrag = await readView(frame)
    expect(afterDrag.x - before.x, '拖拽应把 translateX 平移 +80px').toBeCloseTo(80, 0)
    expect(afterDrag.y - before.y, '拖拽应把 translateY 平移 +40px').toBeCloseTo(40, 0)
    expect(afterDrag.scale, '拖拽不得改变 scale').toBeCloseTo(before.scale, 3)

    await frame.getByRole('button', { name: /Zoom in|放大/i }).click()
    const zoomed = await readView(frame)
    expect(zoomed.scale, '点“放大”后 scale 应变大').toBeGreaterThan(afterDrag.scale)
    expect(zoomed.scale, '每次放大步进应为 +0.1').toBeCloseTo(afterDrag.scale + 0.1, 3)

    await frame.getByRole('button', { name: /Zoom out|缩小/i }).click()
    expect((await readView(frame)).scale, '点“缩小”应抵消 +0.1').toBeCloseTo(
      afterDrag.scale,
      3,
    )

    // 此时仍处于平移状态；重置应回到“按当前 canvas 尺寸计算的 fit”，
    // 而不是回到拖拽前的用户位置。
    await frame.getByRole('button', { name: /Reset view|重置视图/i }).click()
    await expectViewCloseTo(frame, fit, { x: 2, y: 2, scale: 1e-3 })
  })

  test('1280/1023/1280px：开关节点详情跨断点都不重新 fit', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    await waitForInitialFit(frame)

    await dragCanvas(page, frame, 120, 60)
    await frame.getByRole('button', { name: /Zoom in|放大/i }).click()
    const before = await readView(frame)
    const canvasWidthBefore = (await canvasMetrics(frame)).clientWidth

    // 1) 节点详情是 MindMapTree 内的 inline aside，不是 TargetRightPane：
    // canvas 从 774 变窄到 454，但 transform 保持。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const detail = frame.getByTestId('rdlens-mind-map-node-detail')
    await expect(detail).toBeVisible()
    await expect(frame.getByTestId('rdlens-target-right-pane')).toHaveCount(0)
    const canvasWidthAfter = (await canvasMetrics(frame)).clientWidth
    // 原因：节点栏是静态 320px 侧栏，打开会让 canvas 变窄；它不得触发 refit。
    expect(
      Math.abs(canvasWidthAfter - (canvasWidthBefore - 320)),
    ).toBeLessThanOrEqual(2)
    await expectViewCloseTo(frame, before, { x: 0.5, y: 0.5, scale: 1e-3 })

    // 2) 1280px 下节点详情的 close 是 `lg:hidden`，缩到 1023px 切到
    // sheet 形态后才有可见按钮；缩放本身也不得 refit。
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeHidden()
    await setViewport(page, 1023)
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeVisible()
    await expectViewCloseTo(frame, before, { x: 0.5, y: 0.5, scale: 1e-3 })

    await frame.getByTestId('rdlens-mind-map-node-close').click()
    await expect(detail).toHaveCount(0)
    await expectViewCloseTo(frame, before, { x: 0.5, y: 0.5, scale: 1e-3 })

    // 3) 跨断点回到 1280px：仍不得 refit。
    await setViewport(page, 1280)
    await expectViewCloseTo(frame, before, { x: 0.5, y: 0.5, scale: 1e-3 })
  })

  test('1024px：仍为 canvas；开右栏后左栏收起，canvas 变窄但不重新 fit', async ({ page }) => {
    const frame = await bootAt(page, 1024)
    await openMindMapDocument(frame)
    const fit = await waitForInitialFit(frame)

    // 1024px 下同样验证拖拽/缩放/重置（canvas 事件层与窗口宽度无关）。
    await dragCanvas(page, frame, 40, 20)
    const dragged = await readView(frame)
    expect(dragged.x - fit.x, '1024px 拖拽应平移 +40px').toBeCloseTo(40, 0)
    expect(dragged.y - fit.y, '1024px 拖拽应平移 +20px').toBeCloseTo(20, 0)
    await frame.getByRole('button', { name: /Zoom in|放大/i }).click()
    expect((await readView(frame)).scale, '1024px 放大步进应为 +0.1').toBeCloseTo(
      dragged.scale + 0.1,
      3,
    )
    await frame.getByRole('button', { name: /Reset view|重置视图/i }).click()
    await expectViewCloseTo(frame, fit, { x: 2, y: 2, scale: 1e-3 })

    const shell = frame.getByTestId('rdlens-target-shell')
    await expect(shell).toHaveAttribute('data-breakpoint', 'compact')
    expect((await canvasMetrics(frame)).layout).toBe('canvas')

    const before = await readView(frame)
    const canvasWidthBefore = (await canvasMetrics(frame)).clientWidth
    await frame.getByTestId('rdlens-target-tasks-trigger').click()

    await expect(shell).toHaveAttribute('data-right-pane-open', 'true')
    await expect(shell).toHaveAttribute('data-left-pane-collapsed', 'true')
    await expect(frame.getByTestId('rdlens-target-sources-aside')).toBeHidden()
    await expect(frame.getByTestId('rdlens-target-right-pane')).toBeVisible()

    // 右栏打开确实改变中央列宽度 => 若错误地 refit，transform 会变。
    const canvasWidthAfter = (await canvasMetrics(frame)).clientWidth
    expect(canvasWidthAfter, '打开右栏应改变 canvas 客户区宽度').not.toBe(canvasWidthBefore)
    await expectViewCloseTo(frame, before, { x: 0.5, y: 0.5, scale: 1e-3 })
    expect((await canvasMetrics(frame)).layout).toBe('canvas')

    // 节点栏在 1024px 是 inline（`lg:` 生效），关闭按钮隐藏。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible()
    await expect(nodeChat.getByTestId('chat-input')).toBeVisible()
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeHidden()

    for (const [locator, label] of [
      [nodeChat, '节点栏'],
      [nodeChat.getByTestId('chat-input'), 'composer 输入框'],
      [nodeChat.getByTestId('chat-send'), 'composer 发送按钮'],
      [frame.getByTestId('rdlens-mind-map-panel'), 'Mind Map 工作区'],
    ] as const) {
      const box = await locator.boundingBox()
      expect(box, `${label} 应有可测量布局盒`).not.toBeNull()
      if (box === null) continue
      expect(box.x, `${label} 左边界不得被裁掉`).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width, `${label} 右边界不得超出 1024px`).toBeLessThanOrEqual(1024.5)
    }

    const overflow = await pageHorizontalOverflow(frame)
    expect(
      overflow.scrollWidth,
      '1024px 打开右栏后不得出现整页横向滚动',
    ).toBeLessThanOrEqual(overflow.innerWidth + 1)
  })

  test('900px：canvas 自动 fit、可见节点不被裁切、可平移缩放；节点栏 sheet/发送/引用精确版本', async ({
    page,
  }) => {
    const frame = await bootAt(page, 900)
    await openMindMapDocument(frame)
    const fit = await waitForInitialFit(frame)
    expect(fit.scale, '900px 下 fit 应缩小而不是 1:1').toBeLessThan(1)
    expect(fit.scale, 'fit 不得低于 0.35 下限').toBeGreaterThanOrEqual(0.35)
    expect((await canvasMetrics(frame)).layout).toBe('canvas')

    // 旧用例的 scrollWidth/scrollLeft 断言删除：fit 之后可见节点应全部落在
    // canvas 客户区内（2px 容差），而不是依赖内层横向滚动才能看全。
    const metrics = await canvasMetrics(frame)
    for (const nodeId of ['node-root', 'node-a', 'node-b', 'node-b1']) {
      expectBoxWithin(await nodeLayerBox(frame, nodeId), metrics, `${nodeId} 节点`)
    }

    const beforeDrag = await readView(frame)
    await dragCanvas(page, frame, 50, 30)
    const afterDrag = await readView(frame)
    expect(afterDrag.x - beforeDrag.x, '900px 下拖拽应平移 +50px').toBeCloseTo(50, 0)
    expect(afterDrag.y - beforeDrag.y, '900px 下拖拽应平移 +30px').toBeCloseTo(30, 0)
    expect(afterDrag.scale, '拖拽不得改变 scale').toBeCloseTo(beforeDrag.scale, 3)

    await frame.getByRole('button', { name: /Zoom in|放大/i }).click()
    expect((await readView(frame)).scale, '900px 下仍可放大').toBeCloseTo(
      afterDrag.scale + 0.1,
      3,
    )
    await frame.getByRole('button', { name: /Reset view|重置视图/i }).click()
    await expectViewCloseTo(frame, fit, { x: 2, y: 2, scale: 1e-3 })

    // sheet 形态：点节点打开节点栏，发送消息后关闭；打开/关闭都不得 refit。
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible()
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeVisible()
    await expectViewCloseTo(frame, fit, { x: 0.5, y: 0.5, scale: 1e-3 })

    const input = nodeChat.getByTestId('chat-input')
    await expect(input).toBeEnabled()
    await input.fill('900px 浏览器验收发送')
    const send = nodeChat.getByTestId('chat-send')
    await expect(send).toBeEnabled()
    await send.click()
    await expect(nodeChat.getByTestId('chat-messages')).toContainText('E2E mock answer')

    await frame.getByTestId('rdlens-mind-map-node-close').click()
    await expect(nodeChat).toBeHidden()
    await expectViewCloseTo(frame, fit, { x: 0.5, y: 0.5, scale: 1e-3 })

    // 引用跳转：记录 network 请求，断言请求的是引用当时的 doc_id/doc_version，
    // 而不是“最新版”接口或后端回退。
    const requests: string[] = []
    page.on('request', (request) => {
      requests.push(request.url())
    })
    // 共享 fixtures 的文档源是 markdown，按设计 `readerLocatorKey` 返回 null
    // （显示“No locator information”）。为覆盖验收项“locator 正确”，仅在本用例
    // 内用同 URL 覆盖为 pdf 详情，验证 citation 的 page_idx 能进入 reader
    // locator；不改共享 fixtures.ts，避免影响其他用例。
    await page.route(
      '**/mind-maps/job-e2e-1/sources/source-e2e-1/document**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            source_id: 'source-e2e-1',
            document_id: 'doc-e2e-1',
            document_version: 'v1',
            status: 'ready',
            content_hash: 'hash-e2e',
            synced_at: '2026-01-01T00:00:00Z',
            last_error: null,
            title: 'E2E 证据来源',
            source_type: 'pdf',
            file_available: false,
            markdown_chunks: [
              {
                chunk_id: 'chunk-e2e-1',
                page_idx: 0,
                markdown: 'E2E 证据原文用于引用阅读器验收。',
                chunk_ordinal: 0,
                content_hash: 'chunk-hash-e2e',
              },
            ],
          }),
        })
      },
    )
    // pdf 阅读器会额外拉当前页图；给一个 1×1 PNG，避免共享 catch-all 返回 JSON
    // 让阅读器落入页图错误态（本用例只验收 locator/版本，不验收页图内容）。
    await page.route(
      '**/mind-maps/job-e2e-1/sources/source-e2e-1/pages/**',
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
          ),
        })
      },
    )
    await frame.locator('[data-mind-map-node="node-a"]').click()
    const citation = frame.getByTestId('rdlens-mind-map-citation').first()
    await expect(citation).toBeVisible()
    await citation.click()

    const reader = frame.getByTestId('rdlens-target-reader')
    await expect(reader).toBeVisible()
    await expect(frame.getByTestId('rdlens-target-reader-back')).toBeFocused()
    await expect(frame.getByTestId('rdlens-target-reader-title')).toHaveText('E2E 证据来源')
    await expect(frame.getByTestId('rdlens-target-reader-locator')).toHaveText(
      /Page 1|第 1 页/,
    )
    await expect(frame.getByTestId('rdlens-target-reader-version-mismatch')).toHaveCount(0)
    await expect
      .poll(
        () =>
          requests.some((url) => {
            const parsed = new URL(url)
            return (
              parsed.pathname.includes(
                `/mind-maps/${JOB_ID}/sources/source-e2e-1/document`,
              ) &&
              parsed.searchParams.get('doc_id') === 'doc-e2e-1' &&
              parsed.searchParams.get('doc_version') === 'v1'
            )
          }),
        { message: '引用阅读器应请求精确的 doc_id=doc-e2e-1&doc_version=v1' },
      )
      .toBe(true)
  })

  test('767px：outline 模式显示标题+摘要、无连线，可折叠展开并打开节点 sheet', async ({ page }) => {
    const frame = await bootAt(page, 767)
    await openMindMapDocument(frame)

    expect((await canvasMetrics(frame)).layout, '767px 应切换到 outline 列表').toBe('outline')
    await expect(frame.locator('[role="tree"]')).toBeVisible()
    expect(await frame.getByTestId('rdlens-mind-map-edge').count(), 'outline 不渲染 SVG 连线').toBe(
      0,
    )
    expect(await visibleNodeIds(frame)).toEqual(['node-a', 'node-b', 'node-b1', 'node-root'])

    const nodeA = frame.locator('[data-mind-map-node="node-a"]')
    await expect(nodeA).toContainText('A 节点摘要')
    await expect(nodeA).toContainText(`${LONG_TITLE}（A）`)
    expect(await nodeA.getAttribute('title'), 'outline 不需要 title 兜底全文').toBeNull()

    const toggle = nodeToggle(frame, 'node-a')
    await expect(toggle).toHaveAccessibleName(/Expand|展开/)
    await toggle.click()
    await expect(frame.locator('[data-mind-map-node="node-a1"]')).toBeVisible()
    await expect(frame.locator('[data-mind-map-node="node-a1"]')).toContainText('A1 节点摘要')
    await expect(toggle).toHaveAccessibleName(/Collapse|收起/)
    await toggle.click()
    await expect(frame.locator('[data-mind-map-node="node-a1"]')).toHaveCount(0)

    await frame.locator('[data-mind-map-node="node-b"]').click()
    const nodeChat = frame.getByTestId('rdlens-mind-map-node-chat')
    await expect(nodeChat).toBeVisible()
    await expect(frame.getByTestId('rdlens-mind-map-node-close')).toBeVisible()
    await expect(nodeChat.getByTestId('chat-input')).toBeVisible()
    await frame.getByTestId('rdlens-mind-map-node-close').click()
    await expect(nodeChat).toBeHidden()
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

  test('1280px：长标题两行截断，但 title 保留全文', async ({ page }) => {
    const frame = await bootAt(page, 1280)
    await openMindMapDocument(frame)
    await waitForInitialFit(frame)

    const button = frame.locator('[data-mind-map-node="node-a"]')
    await expect(button).toHaveAttribute('title', `${LONG_TITLE}（A）`)

    const span = button.locator('span').first()
    const metrics = await span.evaluate((element) => {
      const node = element as HTMLElement
      const style = getComputedStyle(node)
      return {
        lineClamp: style.webkitLineClamp,
        overflow: style.overflow,
        clientHeight: node.clientHeight,
        scrollHeight: node.scrollHeight,
        lineHeight: Number.parseFloat(style.lineHeight),
      }
    })
    expect(metrics.lineClamp, '标题应使用 -webkit-line-clamp: 2').toBe('2')
    expect(metrics.overflow).toBe('hidden')
    expect(metrics.lineHeight).toBeGreaterThan(0)
    // 2 行可见高度：clamp 后 clientHeight≈2×lineHeight，scrollHeight 是完整内容高度。
    expect(metrics.clientHeight).toBeLessThanOrEqual(metrics.lineHeight * 2 + 1)
    expect(metrics.clientHeight).toBeGreaterThanOrEqual(metrics.lineHeight)
    expect(metrics.scrollHeight, '长标题内容高度应超过 2 行（否则没有截断）').toBeGreaterThan(
      metrics.clientHeight,
    )
  })
})
