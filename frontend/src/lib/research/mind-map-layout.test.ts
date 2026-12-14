import { describe, expect, it } from 'vitest'

import { buildMindMapTree } from '@/lib/research/mind-map'
import type { MindMapTreeRow } from '@/lib/research/mind-map'
import {
  MIND_MAP_CANVAS,
  fitMindMapView,
  layoutMindMap,
} from '@/lib/research/mind-map-layout'
import type { MindMapLayout } from '@/lib/research/mind-map-layout'
import type { ResearchMindMapNode } from '@/lib/research/types'

const { nodeWidth, nodeHeight, columnGap, rowGap } = MIND_MAP_CANVAS
const columnStride = nodeWidth + columnGap
const rowStride = nodeHeight + rowGap

function makeNode(
  nodeId: string,
  parentId: string | null,
  childrenOrder: string[] = [],
): ResearchMindMapNode {
  return {
    node_id: nodeId,
    parent_id: parentId,
    kind: parentId === null ? 'root' : 'theme',
    stance: 'overview',
    title: nodeId,
    summary: '',
    citation_ids: [],
    children_order: childrenOrder,
    evidence_status: 'sufficient',
  }
}

function makeRow(node: ResearchMindMapNode, depth: number): MindMapTreeRow {
  return { node, depth, hasChildren: node.children_order.length > 0 }
}

/** 用 `buildMindMapTree` 生成真实前序行，避免手写行顺序掩盖真实调用路径的偏差。 */
function rowsOf(
  nodes: ResearchMindMapNode[],
  collapsed: readonly string[] = [],
): MindMapTreeRow[] {
  return buildMindMapTree(nodes, nodes[0].node_id, new Set(collapsed))
}

function positionsOf(layout: MindMapLayout): Record<string, { depth: number; x: number; y: number }> {
  const output: Record<string, { depth: number; x: number; y: number }> = {}
  for (const node of layout.nodes) {
    output[node.node_id] = { depth: node.depth, x: node.x, y: node.y }
  }
  return output
}

describe('layoutMindMap', () => {
  it('单根节点落在原点并给出最小 bounds', () => {
    const layout = layoutMindMap([makeRow(makeNode('root', null), 0)])

    expect(layout.nodes).toEqual([
      { node_id: 'root', depth: 0, x: 0, y: 0, width: nodeWidth, height: nodeHeight },
    ])
    expect(layout.edges).toEqual([])
    expect(layout.bounds).toEqual({ width: nodeWidth, height: nodeHeight })
  })

  it('根 + 一级多子：叶子顺序占槽位，父节点取首/末子中点', () => {
    const nodes = [
      makeNode('root', null, ['a', 'b', 'c']),
      makeNode('a', 'root'),
      makeNode('b', 'root'),
      makeNode('c', 'root'),
    ]
    const layout = layoutMindMap(rowsOf(nodes))

    expect(positionsOf(layout)).toEqual({
      root: { depth: 0, x: 0, y: rowStride },
      a: { depth: 1, x: columnStride, y: 0 },
      b: { depth: 1, x: columnStride, y: rowStride },
      c: { depth: 1, x: columnStride, y: 2 * rowStride },
    })
    expect(layout.edges).toEqual([
      { from: 'root', to: 'a' },
      { from: 'root', to: 'b' },
      { from: 'root', to: 'c' },
    ])
    expect(layout.bounds).toEqual({
      width: columnStride + nodeWidth,
      height: 2 * rowStride + nodeHeight,
    })
  })

  it('≥3 层：父节点取首/末子节点 y 的中点', () => {
    const nodes = [
      makeNode('root', null, ['a', 'b']),
      makeNode('a', 'root', ['a1']),
      makeNode('a1', 'a'),
      makeNode('b', 'root', ['b1', 'b2']),
      makeNode('b1', 'b'),
      makeNode('b2', 'b'),
    ]
    const layout = layoutMindMap(rowsOf(nodes))

    // 叶子前序：a1 → 槽 0、b1 → 槽 1、b2 → 槽 2。
    expect(positionsOf(layout)).toEqual({
      root: { depth: 0, x: 0, y: (0 + 1.5 * rowStride) / 2 },
      a: { depth: 1, x: columnStride, y: 0 },
      a1: { depth: 2, x: 2 * columnStride, y: 0 },
      b: { depth: 1, x: columnStride, y: 1.5 * rowStride },
      b1: { depth: 2, x: 2 * columnStride, y: rowStride },
      b2: { depth: 2, x: 2 * columnStride, y: 2 * rowStride },
    })
    expect(layout.bounds).toEqual({
      width: 2 * columnStride + nodeWidth,
      height: 2 * rowStride + nodeHeight,
    })
  })

  it('宽兄弟（5 个）：槽位互不重叠，父节点居中', () => {
    const children = ['c0', 'c1', 'c2', 'c3', 'c4']
    const nodes = [
      makeNode('root', null, children),
      ...children.map((id) => makeNode(id, 'root')),
    ]
    const layout = layoutMindMap(rowsOf(nodes))
    const positions = positionsOf(layout)

    for (let index = 0; index < children.length; index += 1) {
      expect(positions[children[index]].y).toBe(index * rowStride)
    }
    expect(positions.root.y).toBe(2 * rowStride)
    expect(layout.bounds.height).toBe(4 * rowStride + nodeHeight)
  })

  it('深链：同列纵向不偏移，宽度按最大深度展开', () => {
    const nodes = [
      makeNode('root', null, ['n1']),
      makeNode('n1', 'root', ['n2']),
      makeNode('n2', 'n1', ['n3']),
      makeNode('n3', 'n2'),
    ]
    const layout = layoutMindMap(rowsOf(nodes))

    expect(positionsOf(layout)).toEqual({
      root: { depth: 0, x: 0, y: 0 },
      n1: { depth: 1, x: columnStride, y: 0 },
      n2: { depth: 2, x: 2 * columnStride, y: 0 },
      n3: { depth: 3, x: 3 * columnStride, y: 0 },
    })
    expect(layout.bounds).toEqual({
      width: 3 * columnStride + nodeWidth,
      height: nodeHeight,
    })
  })

  it('rows 为空：nodes/edges 为空且 bounds 归零', () => {
    expect(layoutMindMap([])).toEqual({
      nodes: [],
      edges: [],
      bounds: { width: 0, height: 0 },
    })
  })

  it('子节点顺序决定 y 槽位', () => {
    const forward = layoutMindMap(
      rowsOf([makeNode('root', null, ['a', 'b']), makeNode('a', 'root'), makeNode('b', 'root')]),
    )
    const reversed = layoutMindMap(
      rowsOf([makeNode('root', null, ['b', 'a']), makeNode('a', 'root'), makeNode('b', 'root')]),
    )

    expect(positionsOf(forward)).toMatchObject({
      a: { y: 0 },
      b: { y: rowStride },
      root: { y: rowStride / 2 },
    })
    expect(positionsOf(reversed)).toMatchObject({
      b: { y: 0 },
      a: { y: rowStride },
      root: { y: rowStride / 2 },
    })
  })

  it('不同子树的槽位连续、互不重叠', () => {
    const nodes = [
      makeNode('root', null, ['a', 'b']),
      makeNode('a', 'root', ['a1', 'a2']),
      makeNode('a1', 'a'),
      makeNode('a2', 'a'),
      makeNode('b', 'root', ['b1']),
      makeNode('b1', 'b'),
    ]
    const layout = layoutMindMap(rowsOf(nodes))

    expect(positionsOf(layout)).toEqual({
      root: { depth: 0, x: 0, y: 110 },
      a: { depth: 1, x: columnStride, y: rowStride / 2 },
      a1: { depth: 2, x: 2 * columnStride, y: 0 },
      a2: { depth: 2, x: 2 * columnStride, y: rowStride },
      b: { depth: 1, x: columnStride, y: 2 * rowStride },
      b1: { depth: 2, x: 2 * columnStride, y: 2 * rowStride },
    })
  })

  it('bounds 由最大深度与最远节点 y 推导', () => {
    const nodes = [
      makeNode('root', null, ['a', 'c']),
      makeNode('a', 'root', ['b']),
      makeNode('b', 'a', ['d']),
      makeNode('d', 'b'),
      makeNode('c', 'root'),
    ]
    const layout = layoutMindMap(rowsOf(nodes))

    expect(layout.bounds).toEqual({
      width: 3 * columnStride + nodeWidth,
      height: rowStride + nodeHeight,
    })
  })

  it('edges 只包含可见父子对且顺序与 rows 一致', () => {
    const rows = [
      makeRow(makeNode('root', null, ['a', 'b']), 0),
      makeRow(makeNode('a', 'root', ['a1']), 1),
      makeRow(makeNode('a1', 'a'), 2),
      makeRow(makeNode('b', 'root'), 1),
      makeRow(makeNode('ghost', 'missing-parent'), 1),
    ]
    const layout = layoutMindMap(rows)

    expect(layout.edges).toEqual([
      { from: 'root', to: 'a' },
      { from: 'a', to: 'a1' },
      { from: 'root', to: 'b' },
    ])
    expect(layout.nodes.map((node) => node.node_id)).toEqual([
      'root',
      'a',
      'a1',
      'b',
      'ghost',
    ])
  })
})

describe('fitMindMapView', () => {
  it('按可用空间等比缩放并居中', () => {
    const transform = fitMindMapView({ width: 2000, height: 1000 }, { width: 1200, height: 800 })

    expect(transform.scale).toBeCloseTo(0.568, 10)
    expect(transform.x).toBeCloseTo(32, 10)
    expect(transform.y).toBeCloseTo(116, 10)
  })

  it('bounds 或 viewport 任一维非正时回退 1:1', () => {
    const empty = layoutMindMap([])
    expect(fitMindMapView(empty.bounds, { width: 1200, height: 800 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
    expect(fitMindMapView({ width: 0, height: 500 }, { width: 1200, height: 800 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
    expect(fitMindMapView({ width: 500, height: -10 }, { width: 1200, height: 800 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
    expect(fitMindMapView({ width: 500, height: 500 }, { width: 0, height: 800 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
    expect(fitMindMapView({ width: 500, height: 500 }, { width: 1200, height: -1 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
  })

  it('内容超宽：缩到 minScale 后水平居中（允许负偏移）', () => {
    const transform = fitMindMapView({ width: 4000, height: 500 }, { width: 1200, height: 800 })

    expect(transform.scale).toBe(MIND_MAP_CANVAS.fitMinScale)
    expect(transform.x).toBeCloseTo(-100, 10)
    expect(transform.y).toBeCloseTo(312.5, 10)
  })

  it('内容超高：缩到 minScale 后垂直居中（允许负偏移）', () => {
    const transform = fitMindMapView({ width: 100, height: 3000 }, { width: 1200, height: 800 })

    expect(transform.scale).toBe(MIND_MAP_CANVAS.fitMinScale)
    expect(transform.x).toBeCloseTo(582.5, 10)
    expect(transform.y).toBeCloseTo(-125, 10)
  })

  it('内容小于视口时绝不放大超过 maxScale=1', () => {
    const transform = fitMindMapView(
      { width: nodeWidth, height: nodeHeight },
      { width: 1200, height: 800 },
    )

    expect(transform.scale).toBe(1)
    expect(transform.x).toBeCloseTo((1200 - nodeWidth) / 2, 10)
    expect(transform.y).toBeCloseTo((800 - nodeHeight) / 2, 10)
  })

  it('默认 padding 留白 32px', () => {
    const transform = fitMindMapView({ width: 1000, height: 1000 }, { width: 1000, height: 1000 })

    expect(transform.scale).toBeCloseTo(0.936, 10)
    expect(transform.x).toBeCloseTo(32, 10)
    expect(transform.y).toBeCloseTo(32, 10)
  })

  it('自定义 padding/minScale/maxScale 生效', () => {
    const transform = fitMindMapView(
      { width: 100, height: 100 },
      { width: 1000, height: 1000 },
      { padding: 0, minScale: 0.1, maxScale: 2 },
    )

    expect(transform).toEqual({ scale: 2, x: 400, y: 400 })
  })
})
