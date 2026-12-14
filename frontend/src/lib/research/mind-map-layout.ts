/**
 * #1482 桌面横向思维导图的纯布局计算。
 *
 * 职责：
 * - 把 `buildMindMapTree` 的有序行投影为横向画布上的节点矩形与父子连线；
 * - 叶子按行前序依次占横向槽位，父节点取首/末子节点 y 的中点，
 *   保证不同子树的槽位连续、互不重叠；
 * - 视图自适应：只缩小不放大，空树/零尺寸画布回退为 1:1；
 * - 纯函数、不引用 DOM（测量与绘制由画布组件负责）。
 */

import type { MindMapTreeRow } from '@/lib/research/mind-map'

export const MIND_MAP_CANVAS = {
  nodeWidth: 240,
  nodeHeight: 72,
  columnGap: 64,
  rowGap: 16,
  fitPadding: 32,
  fitMinScale: 0.35,
  fitMaxScale: 1,
} as const

export interface MindMapLayoutNode {
  node_id: string
  depth: number
  x: number
  y: number
  width: number
  height: number
}

export interface MindMapLayoutEdge {
  from: string
  to: string
}

export interface MindMapLayout {
  nodes: MindMapLayoutNode[]
  edges: MindMapLayoutEdge[]
  bounds: { width: number; height: number }
}

export interface MindMapViewport {
  width: number
  height: number
}

export interface MindMapViewTransform {
  scale: number
  x: number
  y: number
}

/**
 * 行数组（DFS 前序）→ 画布布局。
 *
 * - `x = depth * (nodeWidth + columnGap)`；
 * - 叶子（行内没有可见子节点）按前序依次占槽位，`y = slot * (nodeHeight + rowGap)`；
 * - 父节点 `y` 取首个子节点与末个子节点 `y` 的中点（折叠节点按叶子处理）；
 * - 边只包含「子行在 rows 中且其父节点也在 rows 中」的可见父子对，顺序与 rows 一致。
 */
export function layoutMindMap(rows: MindMapTreeRow[]): MindMapLayout {
  if (rows.length === 0) {
    return { nodes: [], edges: [], bounds: { width: 0, height: 0 } }
  }

  const columnStride = MIND_MAP_CANVAS.nodeWidth + MIND_MAP_CANVAS.columnGap
  const rowStride = MIND_MAP_CANVAS.nodeHeight + MIND_MAP_CANVAS.rowGap

  const visibleIds = new Set<string>()
  for (const row of rows) visibleIds.add(row.node.node_id)

  // 可见子行索引（保持 rows 顺序）；父节点不在 rows 里的行为不参与连线与槽位合并。
  const childrenByParent = new Map<string, number[]>()
  rows.forEach((row, index) => {
    const parentId = row.node.parent_id
    if (parentId === null || !visibleIds.has(parentId)) return
    const bucket = childrenByParent.get(parentId)
    if (bucket === undefined) childrenByParent.set(parentId, [index])
    else bucket.push(index)
  })

  // 叶子先占槽位；有可见子节点的行留空，等子树算完再取中点。
  const positions: Array<{ x: number; y: number } | null> = Array.from(
    { length: rows.length },
    () => null,
  )
  let slot = 0
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (childrenByParent.has(row.node.node_id)) continue
    positions[index] = { x: row.depth * columnStride, y: slot * rowStride }
    slot += 1
  }

  // 前序行里子节点一定排在父节点之后，倒序遍历即可先算完子树。
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (positions[index] !== null) continue
    const row = rows[index]
    const children = childrenByParent.get(row.node.node_id) ?? []
    const firstChild = children.length > 0 ? positions[children[0]] : null
    const lastChild = children.length > 0 ? positions[children[children.length - 1]] : null
    const x = row.depth * columnStride
    if (firstChild === null || lastChild === null) {
      // 防御：rows 不是前序（子行缺失/顺序异常）时退回独立槽位，避免 NaN 坐标。
      positions[index] = { x, y: slot * rowStride }
      slot += 1
      continue
    }
    positions[index] = { x, y: (firstChild.y + lastChild.y) / 2 }
  }

  const nodes: MindMapLayoutNode[] = []
  let maxDepth = 0
  let maxY = 0
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    const position = positions[index]
    if (position === null) continue
    maxDepth = Math.max(maxDepth, row.depth)
    maxY = Math.max(maxY, position.y)
    nodes.push({
      node_id: row.node.node_id,
      depth: row.depth,
      x: position.x,
      y: position.y,
      width: MIND_MAP_CANVAS.nodeWidth,
      height: MIND_MAP_CANVAS.nodeHeight,
    })
  }

  const edges: MindMapLayoutEdge[] = []
  for (const row of rows) {
    const parentId = row.node.parent_id
    if (parentId === null || !visibleIds.has(parentId)) continue
    edges.push({ from: parentId, to: row.node.node_id })
  }

  return {
    nodes,
    edges,
    bounds: {
      width: maxDepth * columnStride + MIND_MAP_CANVAS.nodeWidth,
      height: maxY + MIND_MAP_CANVAS.nodeHeight,
    },
  }
}

/**
 * 内容边界 → 视口变换（居中 + 等比缩放）。
 *
 * 任一维 `<= 0` 直接回退 `{scale:1,x:0,y:0}`；否则
 * `scale = clamp(min((vw-2p)/w, (vh-2p)/h), minScale, maxScale)`，
 * 再按缩放后的尺寸居中。默认 `maxScale = 1`，即绝不放大。
 *
 * 缩到 `minScale` 后内容仍大于视口时（极窄/极矮画布），偏移钉在 `0`：
 * 居中会产生负偏移，把内容两端同时裁到画布外；钉在左上后至少从起点可见，
 * 其余部分由拖拽平移覆盖。
 */
export function fitMindMapView(
  bounds: { width: number; height: number },
  viewport: MindMapViewport,
  options: { padding?: number; minScale?: number; maxScale?: number } = {},
): MindMapViewTransform {
  const padding = options.padding ?? MIND_MAP_CANVAS.fitPadding
  const minScale = options.minScale ?? MIND_MAP_CANVAS.fitMinScale
  const maxScale = options.maxScale ?? MIND_MAP_CANVAS.fitMaxScale

  if (
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { scale: 1, x: 0, y: 0 }
  }

  const availableWidth = viewport.width - padding * 2
  const availableHeight = viewport.height - padding * 2
  const rawScale = Math.min(availableWidth / bounds.width, availableHeight / bounds.height)
  const scale = Math.min(Math.max(rawScale, minScale), maxScale)

  const scaledWidth = bounds.width * scale
  const scaledHeight = bounds.height * scale
  return {
    scale,
    // 内容仍超出视口时不要负偏移，否则两端都被裁掉（见函数注释）。
    x: Math.max(0, (viewport.width - scaledWidth) / 2),
    y: Math.max(0, (viewport.height - scaledHeight) / 2),
  }
}
