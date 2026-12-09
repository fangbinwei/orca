import { Terminal } from '@xterm/headless'
import { afterEach, describe, expect, it } from 'vitest'
import { findTerminalFileLinksAtBufferPosition } from './terminal-link-buffer-hit-testing'

const COLS = 80
const terminals: Terminal[] = []

afterEach(() => {
  for (const terminal of terminals.splice(0)) {
    terminal.dispose()
  }
})

async function writeRows(rows: string[]): Promise<Terminal> {
  const terminal = new Terminal({ cols: COLS, rows: rows.length + 2, allowProposedApi: true })
  terminals.push(terminal)
  await new Promise<void>((resolve) => terminal.write(rows.join('\r\n'), resolve))
  return terminal
}

function contentCells(terminal: Terminal, y: number): number[] {
  const line = terminal.buffer.active.getLine(y)
  const cells: number[] = []
  for (let x = 0; x < COLS; x++) {
    const chars = line?.getCell(x)?.getChars() ?? ''
    if (chars.trim()) {
      cells.push(x)
    }
  }
  return cells
}

// Links (not guesses) under a cell, as a click or hover there reads them.
function pathsAt(terminal: Terminal, y: number, x: number): string[] {
  return findTerminalFileLinksAtBufferPosition(
    terminal.buffer.active,
    { x: x + 1, y: y + 1 },
    COLS
  ).links.map((link) => (link.line ? `${link.pathText}:${link.line}` : link.pathText))
}

describe('hard-wrapped terminal path links', () => {
  // Invariant: a path a TUI hard-wraps reads as the same path, from every row it spans.
  it.each([
    {
      name: 'CJK path after full-width prose punctuation',
      rows: ['汇总文件：/Users/alice/产品文档/2025年度用户调研/访谈', '  记录汇总.md'],
      expected: '/Users/alice/产品文档/2025年度用户调研/访谈记录汇总.md'
    },
    {
      name: 'path across three rows split after an extension dot',
      rows: ['见 /Users/alice/文档/很长', '  的目录/子目录/文件.', '  md'],
      expected: '/Users/alice/文档/很长的目录/子目录/文件.md'
    },
    {
      name: 'line suffix split after its colon',
      rows: ['error in src/渲染/组件/终端面板.ts:', '  42'],
      expected: 'src/渲染/组件/终端面板.ts:42'
    },
    {
      name: 'Windows drive split before its root',
      rows: ['report at C:', '  \\Users\\Alice\\报告\\季度总结.md'],
      expected: 'C:\\Users\\Alice\\报告\\季度总结.md'
    }
  ])('joins a $name', async ({ rows, expected }) => {
    const terminal = await writeRows(rows)
    for (let y = 0; y < rows.length; y++) {
      const cells = contentCells(terminal, y)
      const x = y === 0 ? cells.at(-1)! : cells[0]
      expect(pathsAt(terminal, y, x)).toContain(expected)
    }
  })

  it('keeps a sibling path on the continuation row separate', async () => {
    const terminal = await writeRows(['/tmp/产物/final-', '  排版.html · /tmp/产物/draft.md'])
    const cells = contentCells(terminal, 1)
    expect(pathsAt(terminal, 1, cells[0])).toContain('/tmp/产物/final-排版.html')
    expect(pathsAt(terminal, 1, cells.at(-1)!)).toEqual(['/tmp/产物/draft.md'])
  })

  it('reads a row-edge #L fragment together with its soft-wrapped rest', async () => {
    // Why: `#L10abc` is no line fragment, so the path ends at `file.ts`, as it does on one row.
    const tail = `${'x'.repeat(COLS - 2 - '/file.ts#L10'.length)}/file.ts`
    const terminal = await writeRows(['见 src/很长的目录', `  ${tail}#L10abc)`])
    expect(terminal.buffer.active.getLine(2)?.isWrapped).toBe(true)
    for (const [y, x] of [
      [0, contentCells(terminal, 0).at(-1)!],
      [1, 2]
    ]) {
      const paths = pathsAt(terminal, y, x)
      expect(paths).toContain(`src/很长的目录${tail}`)
      expect(paths.filter((path) => path.endsWith(':10'))).toEqual([])
    }
  })
})
