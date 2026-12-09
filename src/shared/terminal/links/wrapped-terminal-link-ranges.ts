import { findTerminalPathMatchAcross, getTerminalPathRowEnd } from './terminal-links'
import type {
  TerminalLinkBuffer,
  TerminalLinkBufferLine,
  TerminalLinkBufferRange
} from './terminal-link-buffer'

type WrappedLogicalRow = {
  y: number
  text: string
  sourceText: string
  columns: number[]
  startIndex: number
  isWrapped: boolean
  lineLength: number
}

export type WrappedLogicalLine = {
  text: string
  rows: WrappedLogicalRow[]
  fingerprint: string
}

const MAX_SOFT_WRAPPED_LINK_ROWS = 200
const MAX_SOFT_WRAPPED_LINK_CHARS = 20_000

function translateLineWithCells(
  line: TerminalLinkBufferLine
): { text: string; columns: number[] } | null {
  let text = ''
  const columns: number[] = []
  let endColumn = 0

  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell?.(x)
    if (!cell?.getWidth || !cell.getChars) {
      return null
    }

    const width = cell.getWidth()
    if (width === 0) {
      continue
    }

    const chars = cell.getChars() || ' '
    text += chars
    for (let i = 0; i < chars.length; i++) {
      columns.push(x)
    }
    endColumn = x + Math.max(width, 1)
  }

  columns.push(endColumn)
  return { text, columns }
}

export function translateLineWithColumns(line: TerminalLinkBufferLine): {
  text: string
  columns: number[]
} {
  const columns: number[] = []
  const text = line.translateToString(false, 0, undefined, columns)

  if (columns.length === text.length + 1) {
    return { text, columns }
  }

  const cellTranslation = translateLineWithCells(line)
  if (cellTranslation) {
    return cellTranslation
  }

  return {
    text,
    columns: Array.from({ length: text.length + 1 }, (_value, index) => index)
  }
}

type HardWrappedRow = Omit<WrappedLogicalRow, 'y' | 'startIndex'>

function trimHardWrappedRow(line: TerminalLinkBufferLine): HardWrappedRow | null {
  const translated = translateLineWithColumns(line)
  const startIndex = translated.text.search(/\S/)
  if (startIndex === -1) {
    return null
  }

  let endIndex = translated.text.length
  while (endIndex > startIndex && /\s/.test(translated.text[endIndex - 1])) {
    endIndex--
  }

  return {
    text: translated.text.slice(startIndex, endIndex),
    sourceText: translated.text,
    columns: translated.columns.slice(startIndex, endIndex + 1),
    isWrapped: line.isWrapped,
    lineLength: line.length
  }
}

function getWrappedRowsFingerprint(rows: WrappedLogicalRow[]): string {
  return rows
    .map(
      (row) => `${row.y}:${row.isWrapped ? 1 : 0}:${row.lineLength}:${row.sourceText}\0${row.text}`
    )
    .join('\n')
}

function toWrappedLogicalLine(rows: WrappedLogicalRow[], text: string): WrappedLogicalLine {
  return { text, rows: [...rows], fingerprint: getWrappedRowsFingerprint(rows) }
}

export function buildWrappedLogicalLine(
  buffer: TerminalLinkBuffer,
  bufferLineNumber: number
): WrappedLogicalLine | null {
  const y = bufferLineNumber - 1
  if (!buffer.getLine(y)) {
    return null
  }

  let startY = y
  let rowCount = 1
  while (startY > 0 && buffer.getLine(startY)?.isWrapped) {
    if (rowCount >= MAX_SOFT_WRAPPED_LINK_ROWS) {
      return null
    }
    startY--
    rowCount++
  }

  let endY = y
  while (buffer.getLine(endY + 1)?.isWrapped) {
    if (rowCount >= MAX_SOFT_WRAPPED_LINK_ROWS) {
      return null
    }
    endY++
    rowCount++
  }

  let text = ''
  const rows: WrappedLogicalRow[] = []
  for (let rowY = startY; rowY <= endY; rowY++) {
    const line = buffer.getLine(rowY)
    if (!line) {
      return null
    }
    const translated = translateLineWithColumns(line)
    // Why: terminal hover runs on the renderer interaction path; enormous
    // no-newline blobs are not useful file links and can freeze the window.
    if (text.length + translated.text.length > MAX_SOFT_WRAPPED_LINK_CHARS) {
      return null
    }
    rows.push({
      y: rowY,
      text: translated.text,
      sourceText: translated.text,
      columns: translated.columns,
      startIndex: text.length,
      isWrapped: line.isWrapped,
      lineLength: line.length
    })
    text += translated.text
  }

  return toWrappedLogicalLine(rows, text)
}

// Why: a row opening with a frame, bullet or separator starts new content, not a path's remainder.
const HARD_WRAP_LAYOUT_START_PATTERN = /^(?:[│┃║|•·>]|[-*+] )/

export function buildHardWrappedPathLogicalLineCandidates(
  buffer: TerminalLinkBuffer,
  bufferLineNumber: number,
  maxRows = 20
): WrappedLogicalLine[] {
  // Why: agent TUIs may hard-wrap long paths into separate terminal rows, so
  // xterm's isWrapped metadata is absent even though the visible path continues.
  const currentY = bufferLineNumber - 1
  if (!buffer.getLine(currentY)) {
    return []
  }
  const trimmedRows = new Map<number, HardWrappedRow | null>()
  const readRow = (y: number): HardWrappedRow | null => {
    let row = trimmedRows.get(y)
    if (row === undefined) {
      const line = buffer.getLine(y)
      row = line ? trimHardWrappedRow(line) : null
      trimmedRows.set(y, row)
    }
    return row
  }

  const candidates: WrappedLogicalLine[] = []
  for (let startY = currentY; startY >= Math.max(0, currentY - maxRows + 1); startY--) {
    const start = readRow(startY)
    // Why: hover calls this for every row; skip rows whose last path stops before the row ends.
    let rowEnd = start ? getTerminalPathRowEnd(start.text) : null
    if (!start || !rowEnd) {
      continue
    }
    const rows = [{ row: start, y: startY }]
    let text = start.text
    let previous = start
    let boundary = text.length
    for (let y = startY + 1; rowEnd && y < startY + maxRows; y++) {
      const next = readRow(y)
      if (!next || !continuesHardWrappedPath(previous, next, rowEnd)) {
        break
      }
      // Why: a soft-wrapped row belongs to the row before it; the path must cross a hard wrap.
      if (!next.isWrapped) {
        boundary = text.length
      }
      text += next.text
      rows.push({ row: next, y })
      previous = next
      // Why: the single-row path pattern decides the join, so a path reads the same wrapped or not.
      const match = findTerminalPathMatchAcross(text, start.text.length, boundary)
      if (!match) {
        break
      }
      // Why: a path at the row edge may go on in a soft-wrapped next row (`#L10` + `abc`), so
      // read it once that row is joined.
      const following = y + 1 < startY + maxRows ? readRow(y + 1) : null
      const runsIntoSoftWrap =
        match.endIndex === text.length &&
        following?.isWrapped === true &&
        continuesHardWrappedPath(next, following, 'path')
      if (y >= currentY && !runsIntoSoftWrap) {
        // Why: after a space, keep the row's text so callers still read a spaced path leftward;
        // glued text (`[`, `：`) starts the path, as markdown labels and CJK prose do.
        const sliceStart = /\s/.test(text[match.startIndex - 1] ?? ' ') ? 0 : match.startIndex
        candidates.push(sliceHardWrappedRows(rows, sliceStart, match.endIndex))
      }
      rowEnd = getTerminalPathRowEnd(text)
    }
  }

  return candidates.sort((left, right) => right.rows.length - left.rows.length)
}

function continuesHardWrappedPath(
  previous: HardWrappedRow,
  row: HardWrappedRow,
  previousEnd: 'path' | 'drive'
): boolean {
  // Why: across a soft wrap, spaces at the seam are real text, not a TUI's continuation indent.
  if (
    (row.isWrapped && (/^\s/.test(row.sourceText) || /\s$/.test(previous.sourceText))) ||
    HARD_WRAP_LAYOUT_START_PATTERN.test(row.text)
  ) {
    return false
  }
  return previousEnd === 'path' || /^[\\/]/.test(row.text)
}

function sliceHardWrappedRows(
  rows: { row: HardWrappedRow; y: number }[],
  startIndex: number,
  endIndex: number
): WrappedLogicalLine {
  const sliced: WrappedLogicalRow[] = []
  let text = ''
  let rowStart = 0
  for (const { row, y } of rows) {
    const from = Math.max(0, startIndex - rowStart)
    const to = Math.min(row.text.length, endIndex - rowStart)
    rowStart += row.text.length
    if (from >= to) {
      continue
    }
    sliced.push({
      ...row,
      y,
      text: row.text.slice(from, to),
      columns: row.columns.slice(from, to + 1),
      startIndex: text.length
    })
    text += row.text.slice(from, to)
  }
  return toWrappedLogicalLine(sliced, text)
}

function mapLogicalIndexToBufferPosition(
  logicalLine: WrappedLogicalLine,
  index: number,
  bias: 'start' | 'end'
): { x: number; y: number } | null {
  for (let rowIndex = 0; rowIndex < logicalLine.rows.length; rowIndex++) {
    const row = logicalLine.rows[rowIndex]
    const rowStart = row.startIndex
    const rowEnd = rowStart + row.text.length
    const isTarget =
      bias === 'start'
        ? index < rowEnd || (index === rowEnd && rowIndex === logicalLine.rows.length - 1)
        : index <= rowEnd && (index > rowStart || rowIndex === 0)

    if (!isTarget) {
      continue
    }

    const localIndex = Math.max(0, Math.min(index - rowStart, row.columns.length - 1))
    const column = row.columns[localIndex] ?? localIndex
    return { x: column, y: row.y + 1 }
  }

  return null
}

export function rangeForParsedFileLink(
  logicalLine: WrappedLogicalLine,
  startIndex: number,
  endIndex: number
): TerminalLinkBufferRange | null {
  const start = mapLogicalIndexToBufferPosition(logicalLine, startIndex, 'start')
  const end = mapLogicalIndexToBufferPosition(logicalLine, endIndex, 'end')
  if (!start || !end) {
    return null
  }

  return {
    // Why: xterm's link hit-test uses 1-based inclusive coordinates, while
    // parsed file links use zero-based half-open string indexes.
    start: { x: start.x + 1, y: start.y },
    end: { x: end.x, y: end.y }
  }
}
